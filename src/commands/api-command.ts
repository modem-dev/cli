import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { resolveCliSession } from '../auth/cli-session.ts';
import { assertExpectedOrganizationId, resolveCredentialOrganization } from '../auth/organization-binding.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, markCliFailureOutputWritten, type CliNextStep } from '../core/cli-errors.ts';
import {
    classifyApiResponse,
    MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES,
    sendApiRequest,
    type ClassifyApiResponseOptions,
    type CliHttpResponse,
} from '../http/http-transport.ts';
import { applyApiIdempotencyKey, assertApiIdempotencyControls } from '../http/idempotency-key.ts';
import { createAppliedMutationOutputFailure, sendIdempotentMutation } from '../http/mutation-executor.ts';
import {
    applyJsonFormatAlias,
    parseCliOutputFormat,
    writeRawCliResponseBody,
    writeJsonPayload,
    type CliOutputFormat,
} from '../output/cli-output.ts';
import { assertCommandOutputWritable, reserveRawCommandOutput, writeBoundedCommandPayload } from '../output/command-output.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import {
    assertRawApiRecoveryRequestBounds,
    createRawApiRecoveryManifest,
    readRawApiRecoveryReplay,
    removeRawApiRecoveryReplay,
    type RawApiRecoveryManifest,
    type RawApiRecoveryReplay,
} from '../request/raw-api-recovery.ts';
import { removeRecoveryInputReference, type RecoveryInputReference } from '../request/recovery-input.ts';
import { resolveApiRequestBody } from '../request/request-body.ts';
import { createApiRequestHeaders } from '../request/request-headers.ts';
import { resolveApiRequestUrl } from '../request/request-url.ts';
import {
    decodedJsonContainsKnownSecret,
    jsonEscapedTextContainsKnownSecret,
    parseDecodedJsonText,
    percentEncodedTextContainsKnownSecret,
    summarizeOpaqueBody,
    type OpaqueBodySummary,
} from '../safety/secret-redaction.ts';

const methodSchema = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
export { MODEM_CLI_VERSION };
/** Version of the machine-readable command and recovery-step contract. */
export const MODEM_COMMAND_SPEC_VERSION = '2';

interface ApiCommandOptions {
    readonly data?: string;
    readonly dataSha256?: string;
    readonly header: string[];
    readonly query: string[];
    readonly idempotencyKey?: string;
    readonly replayFile?: string;
    readonly replaySha256?: string;
    readonly consumeReplay?: boolean;
    readonly expectedOrgId?: string;
    readonly idempotency: boolean;
    readonly format?: CliOutputFormat;
    readonly outputFile?: string;
    readonly dryRun?: boolean;
}

/** Raw API request state after an optional secure replay manifest is applied. */
interface ResolvedRawApiExecution {
    readonly method: string;
    readonly path: string;
    readonly query: readonly string[];
    readonly header: readonly string[];
    readonly bodyFromManifest?: string;
    readonly idempotencyKey?: string;
    readonly expectedOrgId?: string;
    readonly idempotency: boolean;
    readonly sourceReplay?: RawApiRecoveryReplay;
    readonly sourceRecoveryReference?: RecoveryInputReference;
}

type RawApiDryRunBodyKind = 'json' | 'form' | 'text' | 'other';

/** Shape-only body metadata that cannot echo a caller-supplied media type or payload. */
interface SafeDryRunBody extends Omit<OpaqueBodySummary, 'content_type'> {
    readonly kind: RawApiDryRunBodyKind;
}

/** Shortest sensitive header value redacted from responses; a shorter one would match unrelated response text. */
const MIN_REDACTABLE_HEADER_VALUE_CHARACTERS = 8;

interface ApiDryRunRequestPayload {
    method: string;
    path_segment_count: number;
    query_parameter_count: number;
    header_count: number;
    body?: SafeDryRunBody;
}

interface ApiDryRunPayload {
    readonly ok: true;
    readonly dry_run: true;
    readonly sent: false;
    readonly metadata: {
        readonly cli_version: string;
        readonly command_spec_version: string;
    };
    readonly request: ApiDryRunRequestPayload;
}

/** Registers `modem api`, the raw authenticated request passthrough. */
export function registerApiCommand(program: Command, dependencies: CliCommandDependencies): void {
    program
        .command('api')
        .description('Send an authenticated API request')
        .argument('<METHOD>', 'HTTP method', parseMethod)
        .argument('<path>', 'path beneath the API root')
        .option('-d, --data <value>', 'raw request body: JSON literal, @file, or - for stdin; sent without schema validation or wrapping')
        .option('--data-sha256 <digest>', 'require resolved request body bytes to match SHA-256')
        .option('--replay-file <path>', 'secure request manifest emitted by a prior recovery step')
        .option('--replay-sha256 <digest>', 'require recovery manifest bytes to match SHA-256')
        .option('--consume-replay', 'remove generated replay artifacts after successful output')
        .option('-H, --header <header>', 'request header', collectOption, [])
        .option('-q, --query <query>', 'query key=value', collectOption, [])
        .option('--idempotency-key <key>', 'explicit idempotency key')
        .option('--expected-org-id <id>', 'refuse a mutation under another active organization')
        .option('--no-idempotency', 'disable automatic idempotency keys')
        .option('--dry-run', 'validate request grammar offline and print shape-only metadata without sending it')
        .option('--format <format>', 'json or pretty', parseCliOutputFormat)
        .option('--json', 'alias for --format json')
        .option('--output-file <path>', 'write full successful API output to a secure file; do not commit blindly')
        .addHelpText(
            'after',
            `
This is the raw escape hatch. Its --data is the request body sent without schema
validation or wrapping, distinct from generated resource commands, whose --input is a
schema-known JSON object. A raw body declared as JSON must still contain valid JSON.
Either way, send the exact OpenAPI request shape, including
plural wrappers such as companies, people, and identifications; the CLI never wraps or
unwraps a singular form.

Examples:
  modem api GET /topics --query limit=10
  modem api POST /companies --data '{"companies":[{"domain":"acme.example","name":"Acme"}]}'
`,
        )
        .hook('preAction', applyJsonFormatAlias)
        .action(async (method: string, path: string, options: ApiCommandOptions) => {
            if (options.format === 'jsonl') {
                throw new CliExit('Raw API responses do not emit record-oriented JSONL', 3, {
                    code: 'CLI_JSONL_REQUIRES_RECORDS',
                });
            }
            const execution = await resolveRawApiExecution(method, path, options, dependencies);
            assertApiIdempotencyControls(execution.method, execution.idempotencyKey ?? options.idempotencyKey, execution.idempotency);
            if (isMutationMethod(execution.method) && execution.idempotency) {
                assertRawApiRecoveryRequestBounds({
                    path: execution.path,
                    query: execution.query,
                });
            }
            if (options.dryRun) {
                await writeApiDryRun(execution, options, dependencies);
                return;
            }
            // Same rule as the generated commands: refuse a doomed output destination before the request is sent.
            await assertCommandOutputWritable(dependencies.io, options.outputFile);
            const session = await resolveCliSession(dependencies);
            const isMutation = isMutationMethod(execution.method);
            const requestUrl = resolveApiRequestUrl(session.apiUrl, execution.path, execution.query);
            // The session's fetch adds Authorization, a reserved request header.
            const headers = createApiRequestHeaders(execution.header);
            const body =
                execution.bodyFromManifest === undefined
                    ? await resolveApiRequestBody(options.data, execution.method, headers, dependencies.io, options.dataSha256)
                    : execution.bodyFromManifest;
            applyApiIdempotencyKey(headers, execution.method, execution.idempotencyKey ?? options.idempotencyKey, execution.idempotency);
            const requestSecrets = collectLiveResponseSecrets(headers, execution.header, session.secrets);
            // Read the session's secrets again after the request: a person's token may have rotated while it was sent.
            const responseSecrets = (): string[] => [...requestSecrets, ...session.secrets];
            let expectedOrganizationId = execution.expectedOrgId;
            if (isMutation) {
                const identity = await resolveCredentialOrganization(session);
                assertExpectedOrganizationId(expectedOrganizationId, identity.organization.id);
                expectedOrganizationId = identity.organization.id;
            }
            const idempotencyKey = headers.get('Idempotency-Key') ?? undefined;
            const createdRecoveryReference =
                isMutation && idempotencyKey !== undefined && execution.sourceRecoveryReference === undefined
                    ? await createRawApiRecoveryManifest(dependencies.io, createRawApiRecoveryState(execution, body, idempotencyKey))
                    : undefined;
            const recoveryReference =
                isMutation && idempotencyKey !== undefined ? (createdRecoveryReference ?? execution.sourceRecoveryReference) : undefined;
            const consumeRecoveryReference = createdRecoveryReference !== undefined || options.consumeReplay === true;
            const retryStep: CliNextStep | undefined =
                recoveryReference === undefined
                    ? undefined
                    : {
                          action: 'retry_request',
                          argv: createRawApiReplayArgv(
                              execution.method,
                              recoveryReference,
                              consumeRecoveryReference,
                              options.outputFile,
                              expectedOrganizationId,
                          ),
                      };
            const appliedReplayStep: CliNextStep | undefined =
                recoveryReference === undefined
                    ? undefined
                    : {
                          action: 'replay_request',
                          argv: createRawApiReplayArgv(
                              execution.method,
                              recoveryReference,
                              consumeRecoveryReference,
                              undefined,
                              expectedOrganizationId,
                          ),
                      };
            const requestInit: RequestInit = {
                method: execution.method,
                headers,
            };
            if (body !== undefined) requestInit.body = body;
            const streamedOutput =
                !isMutation && options.outputFile !== undefined
                    ? await reserveRawCommandOutput(dependencies.io, options.outputFile)
                    : undefined;
            let response: CliHttpResponse;
            try {
                let rawResponse: CliHttpResponse;
                let classificationOptions: ClassifyApiResponseOptions;
                if (!isMutation) {
                    rawResponse =
                        streamedOutput === undefined
                            ? await sendApiRequest(session.fetch, requestUrl, requestInit, {
                                  retryableTransportFailure: true,
                              })
                            : await sendApiRequest(session.fetch, requestUrl, requestInit, {
                                  successfulBodyWriter: streamedOutput.write,
                                  maximumSuccessfulBodyBytes: MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES,
                                  retryableTransportFailure: true,
                              });
                    classificationOptions = { secrets: responseSecrets() };
                } else if (idempotencyKey === undefined) {
                    rawResponse = await sendApiRequest(session.fetch, requestUrl, requestInit);
                    classificationOptions = { secrets: responseSecrets(), allowRetry: false };
                } else {
                    rawResponse = await sendIdempotentMutation({
                        fetchImplementation: session.fetch,
                        url: requestUrl,
                        init: requestInit,
                        secrets: requestSecrets,
                        idempotencyKey,
                        retryStep,
                    });
                    classificationOptions = {
                        secrets: responseSecrets(),
                        idempotencyKey,
                        retryNextStep: retryStep,
                    };
                }
                response = classifyRawApiResponse(rawResponse, classificationOptions, dependencies.io);
            } catch (cause) {
                await streamedOutput?.abort();
                throw cause;
            }
            try {
                if (streamedOutput !== undefined) {
                    await streamedOutput.complete();
                } else {
                    await writeBoundedCommandPayload(dependencies.io, {
                        payload: response.parsedBody,
                        native: true,
                        rawContents: response.parsedBody === undefined ? response.rawText : undefined,
                        response,
                        format: options.format,
                        outputFile: options.outputFile,
                    });
                }
                if (createdRecoveryReference !== undefined) {
                    await removeRecoveryInputReference(dependencies.io, createdRecoveryReference).catch(() => undefined);
                }
                if (options.consumeReplay === true && execution.sourceReplay !== undefined) {
                    await removeRawApiRecoveryReplay(dependencies.io, execution.sourceReplay).catch(() => undefined);
                }
            } catch (cause) {
                if (!isMutation) throw cause;
                throw createAppliedMutationOutputFailure(cause, response, idempotencyKey, appliedReplayStep);
            }
        });

    suppressHelpSubcommands(program);
}

/** Preserves a raw API HTTP failure body on stdout while retaining its classified process exit. */
function classifyRawApiResponse(
    response: CliHttpResponse,
    options: ClassifyApiResponseOptions,
    io: CliCommandDependencies['io'],
): CliHttpResponse {
    try {
        return classifyApiResponse(response, options);
    } catch (cause) {
        if (!(cause instanceof CliExit)) throw cause;
        if (rawApiResponseContainsKnownSecret(response, options.secrets ?? [])) throw cause;
        writeRawCliResponseBody(io, response);
        throw markCliFailureOutputWritten(cause);
    }
}

/** Detects direct and JSON-escaped reflections before a raw failure body can expose the credential or a sensitive header value. */
function rawApiResponseContainsKnownSecret(response: CliHttpResponse, secrets: readonly string[]): boolean {
    const responseTexts = [response.rawText];
    if (response.rawBytes !== undefined) {
        const decodedBytes = decodeRawApiResponseBytes(response.rawBytes, response.headers);
        if (decodedBytes === undefined) return true;
        if (decodedBytes !== response.rawText) responseTexts.push(decodedBytes);
    }
    return responseTexts.some((responseText) => rawApiResponseTextContainsKnownSecret(responseText, secrets));
}

/** Checks one decoded representation for direct, JSON-decoded, or JSON-escaped known secrets. */
function rawApiResponseTextContainsKnownSecret(responseText: string, secrets: readonly string[]): boolean {
    if (secrets.some((secret) => secret.length > 0 && responseText.includes(secret))) return true;
    if (percentEncodedTextContainsKnownSecret(responseText, secrets)) return true;
    try {
        return decodedJsonContainsKnownSecret(parseDecodedJsonText(responseText), secrets);
    } catch {
        return jsonEscapedTextContainsKnownSecret(responseText, secrets);
    }
}

/** Decodes the exact raw bytes for secret scanning, or fails closed for unknown and invalid encodings. */
function decodeRawApiResponseBytes(rawBytes: Uint8Array, headers: Headers): string | undefined {
    const contentType = headers.get('content-type');
    const charsetMatch = /(?:^|;)\s*charset\s*=\s*"?([^;"\s]+)/iu.exec(contentType ?? '');
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    const declaredCharset = charsetMatch?.[1]?.toLowerCase();
    if (declaredCharset === undefined && mediaType !== 'application/json' && !mediaType?.endsWith('+json')) return undefined;
    const charset = declaredCharset ?? 'utf-8';
    try {
        return new TextDecoder(charset, { fatal: true }).decode(rawBytes);
    } catch {
        return undefined;
    }
}

/**
 * Keeps help syntax uniform by removing Commander's positional help pseudo-command everywhere.
 *
 * Human-readable usage always appends `--help` to the ordinary command path. Bare groups retain
 * their explicit actions that print an overview, while agents use `commands` and `describe` for
 * structured discovery.
 */
function suppressHelpSubcommands(command: Command): void {
    command.helpCommand(false);
    for (const childCommand of command.commands) suppressHelpSubcommands(childCommand);
}

/** Applies an optional private replay manifest while rejecting ambiguous request overrides. */
async function resolveRawApiExecution(
    method: string,
    requestPath: string,
    options: ApiCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<ResolvedRawApiExecution> {
    if (options.replayFile === undefined) {
        if (options.replaySha256 !== undefined) {
            throw new CliExit('--replay-sha256 requires --replay-file', 3, { code: 'CLI_API_REPLAY_FILE_REQUIRED' });
        }
        if (options.consumeReplay === true) {
            throw new CliExit('--consume-replay requires --replay-file', 3, { code: 'CLI_API_REPLAY_FILE_REQUIRED' });
        }
        return {
            method,
            path: requestPath,
            query: options.query,
            header: options.header,
            idempotencyKey: options.idempotencyKey,
            expectedOrgId: options.expectedOrgId,
            idempotency: options.idempotency,
        };
    }
    if (
        options.dryRun ||
        options.data !== undefined ||
        options.dataSha256 !== undefined ||
        options.query.length > 0 ||
        options.header.length > 0 ||
        options.idempotencyKey !== undefined ||
        options.idempotency === false
    ) {
        throw new CliExit('A raw API replay manifest cannot be combined with request-building options', 3, {
            code: 'CLI_API_REPLAY_OPTION_CONFLICT',
        });
    }
    if (options.replaySha256 === undefined) {
        throw new CliExit('--replay-file requires --replay-sha256', 3, {
            code: 'CLI_API_REPLAY_SHA256_REQUIRED',
        });
    }
    const sourceReplay = await readRawApiRecoveryReplay(dependencies.io, options.replayFile, options.replaySha256);
    const manifest = sourceReplay.manifest;
    if (isMutationMethod(manifest.method) && manifest.automatic_idempotency && manifest.idempotency_key === undefined) {
        throw new CliExit('A mutation replay with automatic idempotency requires a stored idempotency key', 3, {
            code: 'CLI_API_REPLAY_IDEMPOTENCY_KEY_REQUIRED',
        });
    }
    return {
        method: manifest.method,
        path: manifest.path,
        query: manifest.query,
        header: manifest.headers,
        bodyFromManifest: manifest.body,
        idempotencyKey: manifest.idempotency_key,
        expectedOrgId: options.expectedOrgId,
        idempotency: manifest.automatic_idempotency,
        sourceReplay,
        sourceRecoveryReference: {
            argument: `@${path.resolve(dependencies.io.cwd(), options.replayFile)}`,
            sha256: options.replaySha256,
            storage: 'digest-bound-source',
        },
    };
}

/** Emits a shape-only raw API request preview without credentials, network access, or recovery artifacts. */
async function writeApiDryRun(
    execution: ResolvedRawApiExecution,
    options: ApiCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const apiRootUrl = resolveModemOrigins(dependencies.io).apiUrl;
    const requestUrl = resolveApiRequestUrl(apiRootUrl, execution.path, execution.query);
    const headers = createApiRequestHeaders(execution.header);
    const body = await resolveApiRequestBody(options.data, execution.method, headers, dependencies.io, options.dataSha256);
    const safeBody = createSafeDryRunBody(headers, body);
    const requestPathname = requestUrl.pathname.slice(apiRootUrl.pathname.length);
    const request: ApiDryRunRequestPayload = {
        method: execution.method,
        path_segment_count: requestPathname.split('/').filter(Boolean).length,
        query_parameter_count: requestUrl.searchParams.size,
        header_count: [...headers.keys()].length,
    };
    if (safeBody !== undefined) request.body = safeBody;

    const payload: ApiDryRunPayload = {
        ok: true,
        dry_run: true,
        sent: false,
        metadata: { cli_version: MODEM_CLI_VERSION, command_spec_version: MODEM_COMMAND_SPEC_VERSION },
        request,
    };
    writeJsonPayload(dependencies.io, payload, options.format);
}

/** Creates the exact private request manifest consumed by raw API replay. */
function createRawApiRecoveryState(
    execution: ResolvedRawApiExecution,
    body: string | undefined,
    idempotencyKey: string | undefined,
): RawApiRecoveryManifest {
    return {
        version: 1,
        method: methodSchema.parse(execution.method),
        path: execution.path,
        query: [...execution.query],
        headers: [...execution.header],
        body,
        idempotency_key: idempotencyKey,
        automatic_idempotency: execution.idempotency,
    };
}

/** Builds executable raw API argv that references a digest-bound private manifest, never resolved request values. */
function createRawApiReplayArgv(
    method: string,
    recoveryReference: RecoveryInputReference,
    consumeReplay: boolean,
    outputFile: string | undefined,
    expectedOrganizationId?: string,
): string[] {
    return [
        'modem',
        'api',
        method,
        '/',
        '--replay-file',
        recoveryReference.argument.slice(1),
        '--replay-sha256',
        recoveryReference.sha256,
        ...(consumeReplay ? ['--consume-replay'] : []),
        ...(expectedOrganizationId === undefined ? [] : ['--expected-org-id', expectedOrganizationId]),
        ...(outputFile === undefined ? [] : ['--output-file', outputFile]),
        '--format',
        'json',
    ];
}

/** Represents every schema-less raw request body only by a finite kind, byte count, and digest. */
function createSafeDryRunBody(headers: Headers, body: string | undefined): SafeDryRunBody | undefined {
    if (body === undefined) return undefined;
    const summary = summarizeOpaqueBody(headers, body);
    return {
        body_omitted: true,
        kind: classifyRawApiDryRunBodyKind(headers),
        byte_count: summary.byte_count,
        sha256: summary.sha256,
    };
}

/** Maps an arbitrary Content-Type value onto the closed dry-run body-kind contract. */
function classifyRawApiDryRunBodyKind(headers: Headers): RawApiDryRunBodyKind {
    const mediaType = headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType === 'application/json' || mediaType?.endsWith('+json')) return 'json';
    if (mediaType === 'application/x-www-form-urlencoded' || mediaType === 'multipart/form-data') return 'form';
    if (mediaType?.startsWith('text/')) return 'text';
    return 'other';
}

/** Conventional credential-bearing header names. `cookie` only ever appears as a header. */
const SENSITIVE_HEADER_NAME_PATTERN = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

/** Identifies conventional credential-bearing headers for live response redaction. */
function isSensitiveHeaderName(name: string): boolean {
    return SENSITIVE_HEADER_NAME_PATTERN.test(name);
}

/**
 * Collects the exact values redacted from a raw API response: the session's credentials and the values of
 * credential-bearing request headers, each with its percent-encoded spellings.
 *
 * Repeated headers contribute both their combined value and each original entry. Paths, query values, and
 * bodies are ordinary data and contribute nothing.
 */
function collectLiveResponseSecrets(
    headers: Headers,
    originalHeaderEntries: readonly string[],
    credentialSecrets: readonly string[],
): string[] {
    const originalHeaders = originalHeaderEntries.map((headerEntry): [string, string] => {
        const separatorIndex = headerEntry.indexOf(':');
        return [headerEntry.slice(0, separatorIndex).trim(), headerEntry.slice(separatorIndex + 1).trim()];
    });
    const sensitiveHeaderValues = [...headers.entries(), ...originalHeaders]
        .filter(([name, value]) => isSensitiveHeaderName(name) && value.length >= MIN_REDACTABLE_HEADER_VALUE_CHARACTERS)
        .map(([, value]) => value);
    const secrets = [...credentialSecrets, ...sensitiveHeaderValues];
    return [...new Set(secrets.flatMap((secret) => [secret, ...createPercentEncodedSecretVariants(secret)]))];
}

/** Returns canonical URI and form encodings that servers commonly use when reflecting a secret. */
function createPercentEncodedSecretVariants(value: string): string[] {
    const variants = new Set([encodeURIComponent(value), new URLSearchParams([['value', value]]).toString().slice('value='.length)]);
    variants.delete(value);
    return [...variants];
}

/** Identifies methods whose transport failure may hide an already-applied side effect. */
function isMutationMethod(method: string): boolean {
    return method !== 'GET' && method !== 'HEAD';
}

/** Accumulates repeatable header and query options without mutating Commander defaults. */
function collectOption(value: string, previous: string[]): string[] {
    return [...previous, value];
}

/** Normalizes and validates the constrained set of supported HTTP methods. */
function parseMethod(value: string): z.infer<typeof methodSchema> {
    const result = methodSchema.safeParse(value.toUpperCase());
    if (!result.success) {
        throw new InvalidArgumentError('supported methods are GET, HEAD, POST, PUT, PATCH, and DELETE');
    }
    return result.data;
}
