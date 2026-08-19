import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import packageMetadata from '../../package.json' with { type: 'json' };
import { registerAgentCommands } from '../agent/agent-commands.ts';
import { MODEM_PRODUCTION_API_URL, resolveCliCredential } from '../auth/cli-config.ts';
import { assertExpectedOrganizationId, resolveCredentialOrganization } from '../auth/organization-binding.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import {
    classifyApiResponse,
    MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES,
    sendApiRequest,
    type CliHttpResponse,
} from '../http/http-transport.ts';
import { applyApiIdempotencyKey } from '../http/idempotency-key.ts';
import { createAppliedMutationOutputFailure, executeIdempotentMutation } from '../http/mutation-executor.ts';
import {
    applyJsonFormatAlias,
    createCommanderOutput,
    parseCliOutputFormat,
    writeJsonPayload,
    type CliOutputFormat,
} from '../output/cli-output.ts';
import { assertCommandOutputWritable, reserveRawCommandOutput, writeBoundedCommandPayload } from '../output/command-output.ts';
import {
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
import { parseDecodedJsonText, summarizeOpaqueBody, type DecodedJsonValue, type OpaqueBodySummary } from '../safety/secret-redaction.ts';
import { registerArtifactCommand } from './artifact-command.ts';
import { registerAuthCommands } from './auth-command.ts';
import { registerSkillCommand } from './skill-command.ts';

const methodSchema = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Package version rendered by `modem --version` and structured request plans. */
export const MODEM_CLI_VERSION = packageMetadata.version;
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

/** Maximum request-derived values added to exact response redaction for one raw request. */
const MAX_REQUEST_DERIVED_SECRET_COUNT = 128;

/** Maximum total UTF-8 bytes of request-derived values added to response redaction. */
const MAX_REQUEST_DERIVED_SECRET_BYTES = 32 * 1024;

/** Maximum decoded JSON nodes inspected while collecting request-derived response secrets. */
const MAX_REQUEST_SECRET_VISITED_NODES = 10_000;

/** Shortest sensitive named value that can be safely replaced as a response substring. */
const MIN_SAFE_RESPONSE_SECRET_CHARACTERS = 8;

/** Shortest ordinary value considered distinctive enough for reflected-response redaction. */
const MIN_ORDINARY_RESPONSE_SECRET_CHARACTERS = 12;

/** Minimum Shannon entropy per character required before an ordinary value is treated as secret-like. */
const MIN_ORDINARY_RESPONSE_SECRET_ENTROPY_BITS = 3;

/** Maximum prefix length inspected while classifying ordinary candidate entropy. */
const MAX_RESPONSE_SECRET_ENTROPY_SAMPLE_CHARACTERS = 256;

/** Maximum percent-decoding passes used to recover a response-reflected path segment. */
const MAX_RESPONSE_SECRET_PATH_DECODING_PASSES = 8;

/** Whitespace-delimited opaque body values retained with their internal punctuation intact. */
const OPAQUE_REQUEST_BODY_WHITESPACE_TOKEN_PATTERN = /\S+/gu;

/** Structural separators used to recover opaque body values without surrounding syntax. */
const OPAQUE_REQUEST_BODY_STRUCTURAL_TOKEN_PATTERN = /[^\s&=,;:"'{}()[\]<>]+/gu;

type LiveResponseSecretSource = 'body' | 'form' | 'header' | 'opaque-body' | 'path' | 'query';

type DerivedResponseSecretSource = Exclude<LiveResponseSecretSource, 'header'>;

type RetainDerivedResponseSecret = (value: string, source: DerivedResponseSecretSource, sensitiveName: boolean) => void;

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
    recovery_input?: RecoveryInputReference;
    next_steps?: readonly CliNextStep[];
}

/** Builds the Modem command tree without parsing process arguments or catching failures. */
export function createModemCliCommand(dependencies: CliCommandDependencies): Command {
    const commanderOutput = createCommanderOutput(dependencies.io);
    const program = new Command()
        .name('modem')
        .description('Query and update Modem with agent-friendly resource commands')
        .version(MODEM_CLI_VERSION)
        .showHelpAfterError(dependencies.usageErrorFormat === undefined)
        .exitOverride()
        .configureOutput({
            ...commanderOutput,
            writeErr: dependencies.usageErrorFormat === undefined ? commanderOutput.writeErr : () => undefined,
        })
        .addHelpText(
            'after',
            `
Examples:
  modem auth login
  modem commands list topics
  modem topics list --input '{"search":"billing","priorities":["high"]}'
  modem topics url <topicId> --org <orgSlug>
  modem topics update <topicId> --input '{"priority":"high"}'
  modem api GET /topics --query limit=10
`,
        );
    program.action(() => program.outputHelp());

    registerAuthCommands(program, dependencies);
    registerSkillCommand(program, dependencies);
    registerArtifactCommand(program, dependencies);
    registerAgentCommands(program, dependencies);

    program
        .command('api')
        .description('Send an authenticated API request')
        .argument('<METHOD>', 'HTTP method', parseMethod)
        .argument('<path>', 'path beneath the API root')
        .option('-d, --data <value>', 'JSON literal, @file, or - for stdin')
        .option('--data-sha256 <digest>', 'require resolved request body bytes to match SHA-256')
        .option('--replay-file <path>', 'secure request manifest emitted by a prior recovery step')
        .option('--replay-sha256 <digest>', 'require recovery manifest bytes to match SHA-256')
        .option('--consume-replay', 'remove generated replay artifacts after successful output')
        .option('-H, --header <header>', 'request header', collectOption, [])
        .option('-q, --query <query>', 'query key=value', collectOption, [])
        .option('--idempotency-key <key>', 'explicit idempotency key')
        .option('--expected-org-id <id>', 'refuse a mutation under another active organization')
        .option('--no-idempotency', 'disable automatic idempotency keys')
        .option('--dry-run', 'validate and print a redacted request plan without sending it')
        .option('--format <format>', 'json or pretty', parseCliOutputFormat)
        .option('--json', 'alias for --format json')
        .option('--output-file <path>', 'write full output to a secure local file')
        .hook('preAction', applyJsonFormatAlias)
        .action(async (method: string, path: string, options: ApiCommandOptions) => {
            if (options.format === 'jsonl') {
                throw new CliExit('Raw API responses do not emit record-oriented JSONL', 3, {
                    code: 'CLI_JSONL_REQUIRES_RECORDS',
                });
            }
            const execution = await resolveRawApiExecution(method, path, options, dependencies);
            if (options.dryRun) {
                await writeApiDryRun(execution, options, dependencies);
                return;
            }
            // Same rule as the generated commands: refuse a doomed output destination before the request is sent.
            await assertCommandOutputWritable(dependencies.io, options.outputFile);
            const credential = await resolveCliCredential(dependencies.io);
            const isMutation = isMutationMethod(execution.method);
            const requestUrl = resolveApiRequestUrl(new URL(MODEM_PRODUCTION_API_URL), execution.path, execution.query);
            const headers = createApiRequestHeaders(execution.header, credential);
            const body =
                execution.bodyFromManifest === undefined
                    ? await resolveApiRequestBody(options.data, execution.method, headers, dependencies.io, options.dataSha256)
                    : execution.bodyFromManifest;
            applyApiIdempotencyKey(headers, execution.method, execution.idempotencyKey ?? options.idempotencyKey, execution.idempotency);
            const responseSecrets = collectLiveResponseSecrets(headers, credential.reveal(), requestUrl, body);
            let expectedOrganizationId = execution.expectedOrgId;
            if (isMutation) {
                const identity = await resolveCredentialOrganization(dependencies.fetchImplementation, credential);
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
            const retryStep =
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
            const appliedReplayStep =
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
                if (!isMutation) {
                    const rawResponse =
                        streamedOutput === undefined
                            ? await sendApiRequest(dependencies.fetchImplementation, requestUrl, requestInit)
                            : await sendApiRequest(dependencies.fetchImplementation, requestUrl, requestInit, {
                                  successfulBodyWriter: streamedOutput.write,
                                  maximumSuccessfulBodyBytes: MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES,
                              });
                    response = classifyApiResponse(rawResponse, { secrets: responseSecrets });
                } else if (idempotencyKey === undefined) {
                    response = classifyApiResponse(await sendApiRequest(dependencies.fetchImplementation, requestUrl, requestInit), {
                        secrets: responseSecrets,
                        allowRetryNextSteps: false,
                    });
                } else {
                    response = await executeIdempotentMutation({
                        fetchImplementation: dependencies.fetchImplementation,
                        url: requestUrl,
                        init: requestInit,
                        secrets: responseSecrets,
                        idempotencyKey,
                        retryStep,
                    });
                }
            } catch (cause) {
                await streamedOutput?.abort();
                throw cause;
            }
            try {
                if (streamedOutput !== undefined) {
                    await streamedOutput.complete(response);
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
    return program;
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

/** Emits the raw API request without credentials/network access and stores exact replay bytes outside stdout. */
async function writeApiDryRun(
    execution: ResolvedRawApiExecution,
    options: ApiCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const requestUrl = resolveApiRequestUrl(new URL(MODEM_PRODUCTION_API_URL), execution.path, execution.query);
    const headers = createApiRequestHeaders(execution.header);
    const body = await resolveApiRequestBody(options.data, execution.method, headers, dependencies.io, options.dataSha256);
    applyApiIdempotencyKey(headers, execution.method, execution.idempotencyKey, execution.idempotency);
    const idempotencyKey = headers.get('Idempotency-Key') ?? undefined;
    const recoveryReference =
        !isMutationMethod(execution.method) || idempotencyKey !== undefined
            ? await createRawApiRecoveryManifest(dependencies.io, createRawApiRecoveryState(execution, body, idempotencyKey))
            : undefined;
    const safeBody = createSafeDryRunBody(headers, body);
    const apiRootUrl = new URL(MODEM_PRODUCTION_API_URL);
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
    if (recoveryReference !== undefined) {
        payload.recovery_input = recoveryReference;
        payload.next_steps = [
            {
                action: 'execute_request',
                argv: createRawApiReplayArgv(execution.method, recoveryReference, true, options.outputFile, execution.expectedOrgId),
            },
        ];
    }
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

/** Conventional credential-bearing query parameter and body field names. Shared so the URL, the body, and the argv agree. */
const SENSITIVE_NAME_PATTERN = /(?:api[_-]?key|authorization|credential|password|secret|token)/iu;

/** Conventional credential-bearing header names. `cookie` only ever appears as a header. */
const SENSITIVE_HEADER_NAME_PATTERN = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

/** Identifies conventional credential-bearing headers for live response redaction. */
function isSensitiveHeaderName(name: string): boolean {
    return SENSITIVE_HEADER_NAME_PATTERN.test(name);
}

/** Collects a complete bounded set of secret-like request values or rejects the request before transport. */
function collectLiveResponseSecrets(headers: Headers, storedCredential: string, requestUrl: URL, body: string | undefined): string[] {
    const secrets = new Set([storedCredential]);
    for (const [name, value] of headers.entries()) {
        if (!value || !isSensitiveHeaderName(name)) continue;
        assertSafeSensitiveResponseSecret(value, 'header');
        secrets.add(value);
    }
    let retainedDerivedSecretBytes = 0;
    let retainedDerivedSecretCount = 0;
    const retainDerivedSecret: RetainDerivedResponseSecret = (value, source, sensitiveName) => {
        if (!value) return;
        if (sensitiveName) {
            assertSafeSensitiveResponseSecret(value, source);
        } else if (!shouldRetainOrdinaryResponseSecret(value, source)) {
            return;
        }
        if (secrets.has(value)) return;
        const valueBytes = Buffer.byteLength(value);
        if (retainedDerivedSecretCount >= MAX_REQUEST_DERIVED_SECRET_COUNT) {
            throw new CliExit('Raw API response-secret candidate count exceeded its safe limit; request was not sent', 3, {
                code: 'CLI_API_RESPONSE_SECRET_COUNT_LIMIT',
                safeDetails: { maximum_candidates: MAX_REQUEST_DERIVED_SECRET_COUNT },
            });
        }
        if (retainedDerivedSecretBytes + valueBytes > MAX_REQUEST_DERIVED_SECRET_BYTES) {
            throw new CliExit('Raw API response-secret candidate bytes exceeded their safe limit; request was not sent', 3, {
                code: 'CLI_API_RESPONSE_SECRET_BYTES_LIMIT',
                safeDetails: { maximum_bytes: MAX_REQUEST_DERIVED_SECRET_BYTES },
            });
        }
        secrets.add(value);
        retainedDerivedSecretCount += 1;
        retainedDerivedSecretBytes += valueBytes;
    };

    for (const [name, value] of requestUrl.searchParams.entries()) {
        retainDerivedSecret(value, 'query', SENSITIVE_NAME_PATTERN.test(name));
    }
    collectRequestPathSecrets(requestUrl, retainDerivedSecret);
    if (body !== undefined) collectRequestBodySecrets(headers, body, retainDerivedSecret);
    return [...secrets];
}

/** Rejects sensitive named values too short to redact without corrupting unrelated response text. */
function assertSafeSensitiveResponseSecret(value: string, source: LiveResponseSecretSource): void {
    if (value.length >= MIN_SAFE_RESPONSE_SECRET_CHARACTERS) return;
    throw new CliExit('Raw API sensitive value is too short for safe response redaction; request was not sent', 3, {
        code: 'CLI_API_RESPONSE_SECRET_TOO_SHORT',
        safeDetails: { minimum_characters: MIN_SAFE_RESPONSE_SECRET_CHARACTERS, source },
    });
}

/** Retains explicit path/opaque-body values by length and structured ordinary values only when distinctive. */
function shouldRetainOrdinaryResponseSecret(value: string, source: DerivedResponseSecretSource): boolean {
    if (value.length < MIN_ORDINARY_RESPONSE_SECRET_CHARACTERS) return false;
    if (source === 'path' || source === 'opaque-body') return true;
    return hasDistinctiveResponseSecretEntropy(value);
}

/** Reports whether an ordinary structured value has enough entropy for safe exact-substring redaction. */
function hasDistinctiveResponseSecretEntropy(value: string): boolean {
    const sampleLength = Math.min(value.length, MAX_RESPONSE_SECRET_ENTROPY_SAMPLE_CHARACTERS);
    const characterCounts = new Map<string, number>();
    for (let index = 0; index < sampleLength; index += 1) {
        const character = value[index];
        if (character !== undefined) characterCounts.set(character, (characterCounts.get(character) ?? 0) + 1);
    }
    let entropyBits = 0;
    for (const count of characterCounts.values()) {
        const probability = count / sampleLength;
        entropyBits -= probability * Math.log2(probability);
    }
    return entropyBits >= MIN_ORDINARY_RESPONSE_SECRET_ENTROPY_BITS;
}

/** Retains encoded and safely decoded pathname segments that a server may reflect in its response. */
function collectRequestPathSecrets(requestUrl: URL, retainSecret: RetainDerivedResponseSecret): void {
    for (const encodedSegment of requestUrl.pathname.split('/')) {
        if (!encodedSegment) continue;
        retainSecret(encodedSegment, 'path', false);
        let decodedSegment = encodedSegment;
        for (let decodePass = 0; decodePass < MAX_RESPONSE_SECRET_PATH_DECODING_PASSES; decodePass += 1) {
            let nextDecodedSegment: string;
            try {
                nextDecodedSegment = decodeURIComponent(decodedSegment);
            } catch {
                break;
            }
            if (nextDecodedSegment === decodedSegment) break;
            retainSecret(nextDecodedSegment, 'path', false);
            decodedSegment = nextDecodedSegment;
        }
    }
}

/** Dispatches request bodies to JSON, form, or bounded opaque-text candidate collection. */
function collectRequestBodySecrets(headers: Headers, body: string, retainSecret: RetainDerivedResponseSecret): void {
    const contentType = headers.get('Content-Type');
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType === 'application/x-www-form-urlencoded') {
        collectOpaqueRequestStringSecrets(body, retainSecret, 'form');
        for (const [name, value] of new URLSearchParams(body).entries()) {
            retainSecret(name, 'form', false);
            retainSecret(value, 'form', SENSITIVE_NAME_PATTERN.test(name));
        }
        return;
    }
    collectDecodedRequestStringSecrets(body, retainSecret);
}

/** Retains one form or opaque body plus delimiter-separated tokens under the shared candidate limits. */
function collectOpaqueRequestStringSecrets(body: string, retainSecret: RetainDerivedResponseSecret, source: 'form' | 'opaque-body'): void {
    retainSecret(body, source, false);
    for (const tokenPattern of [OPAQUE_REQUEST_BODY_WHITESPACE_TOKEN_PATTERN, OPAQUE_REQUEST_BODY_STRUCTURAL_TOKEN_PATTERN]) {
        for (const tokenMatch of body.matchAll(tokenPattern)) {
            const token = tokenMatch[0];
            if (token !== body) retainSecret(token, source, false);
        }
    }
}

interface PendingRequestSecretValue {
    readonly kind: 'value';
    readonly sensitiveName: boolean;
    readonly value: DecodedJsonValue;
}

interface PendingRequestSecretArray {
    readonly kind: 'array';
    readonly sensitiveName: boolean;
    readonly values: Iterator<DecodedJsonValue>;
}

interface PendingRequestSecretObject {
    readonly kind: 'object';
    readonly entries: Iterator<[string, DecodedJsonValue]>;
    readonly sensitiveName: boolean;
}

type PendingRequestSecretTraversal = PendingRequestSecretValue | PendingRequestSecretArray | PendingRequestSecretObject;

/** Visits bounded decoded request JSON and retains candidate strings without reserializing numbers or exposing the body. */
function collectDecodedRequestStringSecrets(body: string, retainSecret: RetainDerivedResponseSecret): void {
    let decodedBody: DecodedJsonValue;
    try {
        decodedBody = parseDecodedJsonText(body);
    } catch {
        collectOpaqueRequestStringSecrets(body, retainSecret, 'opaque-body');
        return;
    }

    const pendingValues: PendingRequestSecretTraversal[] = [{ kind: 'value', sensitiveName: false, value: decodedBody }];
    let visitedNodes = 0;
    while (pendingValues.length > 0) {
        const pendingValue = pendingValues.pop();
        if (pendingValue === undefined) continue;
        if (pendingValue.kind === 'array') {
            const nextValue = pendingValue.values.next();
            if (nextValue.done) continue;
            pendingValues.push(pendingValue, {
                kind: 'value',
                sensitiveName: pendingValue.sensitiveName,
                value: nextValue.value,
            });
            continue;
        }
        if (pendingValue.kind === 'object') {
            const nextEntry = pendingValue.entries.next();
            if (nextEntry.done) continue;
            const [name, value] = nextEntry.value;
            pendingValues.push(pendingValue, {
                kind: 'value',
                sensitiveName: pendingValue.sensitiveName || SENSITIVE_NAME_PATTERN.test(name),
                value,
            });
            continue;
        }
        if (visitedNodes >= MAX_REQUEST_SECRET_VISITED_NODES) {
            throw new CliExit('Raw API response-secret traversal exceeded its safe limit; request was not sent', 3, {
                code: 'CLI_API_RESPONSE_SECRET_TRAVERSAL_LIMIT',
                safeDetails: { maximum_visited_nodes: MAX_REQUEST_SECRET_VISITED_NODES },
            });
        }
        visitedNodes += 1;
        const { sensitiveName, value } = pendingValue;
        if (isDecodedRequestString(value)) {
            retainSecret(value, 'body', sensitiveName);
            continue;
        }
        if (isDecodedRequestArray(value)) {
            pendingValues.push({ kind: 'array', sensitiveName, values: value[Symbol.iterator]() });
            continue;
        }
        if (isDecodedRequestObject(value)) {
            pendingValues.push({ kind: 'object', entries: Object.entries(value)[Symbol.iterator](), sensitiveName });
        }
    }
}

/** Narrows a decoded request JSON value to its string variant. */
function isDecodedRequestString(value: DecodedJsonValue): value is string {
    return Object.prototype.toString.call(value) === '[object String]';
}

/** Narrows a decoded request JSON value to its array variant. */
function isDecodedRequestArray(value: DecodedJsonValue): value is readonly DecodedJsonValue[] {
    return Array.isArray(value);
}

/** Narrows a decoded request JSON value to its object variant. */
function isDecodedRequestObject(value: DecodedJsonValue): value is { readonly [name: string]: DecodedJsonValue } {
    return value !== null && Object(value) === value && !Array.isArray(value);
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
