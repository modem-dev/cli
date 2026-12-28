import { type Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { resolveCliSession } from '../auth/cli-session.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, markCliFailureOutputWritten } from '../core/cli-errors.ts';
import {
    classifyApiResponse,
    MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES,
    redactApiResponseBody,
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
import { assertCommandOutputWritable, reserveRawCommandOutput, type RawCommandOutputReservation } from '../output/command-output.ts';
import { FORMAT_OPTION_DESCRIPTION } from '../output/output-options.ts';
import { writeRawApiResponse } from '../output/raw-api-output.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import { resolveApiRequestBody } from '../request/request-body.ts';
import { createApiRequestHeaders } from '../request/request-headers.ts';
import { resolveApiRequestUrl } from '../request/request-url.ts';
import { createSecretByteRedactor, summarizeOpaqueBody, type OpaqueBodySummary } from '../safety/secret-redaction.ts';

const methodSchema = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Version of the machine-readable command and recovery-step contract. */
const MODEM_COMMAND_SPEC_VERSION = '2';

interface ApiCommandOptions {
    readonly data?: string;
    readonly header: string[];
    readonly query: string[];
    readonly idempotencyKey?: string;
    readonly idempotency: boolean;
    readonly format?: CliOutputFormat;
    readonly outputFile?: string;
    readonly dryRun?: boolean;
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
        .option('-H, --header <header>', 'request header', collectOption, [])
        .option('-q, --query <query>', 'query key=value', collectOption, [])
        .option('--idempotency-key <key>', 'idempotency key; to repeat a failed write safely, pass the key its failure reported')
        .option('--no-idempotency', 'disable automatic idempotency keys')
        .option('--dry-run', 'validate request grammar offline and print shape-only metadata without sending it')
        .option('--format <format>', FORMAT_OPTION_DESCRIPTION, parseCliOutputFormat)
        .option('--json', 'alias for --format json')
        .option('--output-file <path>', 'write the complete response to this new mode-0600 file; do not commit blindly')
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
            assertApiIdempotencyControls(method, options.idempotencyKey, options.idempotency);
            if (options.dryRun) {
                await writeApiDryRun(method, path, options, dependencies);
                return;
            }
            // Same rule as the generated commands: refuse a doomed output destination before the request is sent.
            await assertCommandOutputWritable(dependencies.io, options.outputFile);
            const session = await resolveCliSession(dependencies);
            const isMutation = isMutationMethod(method);
            const requestUrl = resolveApiRequestUrl(session.apiUrl, path, options.query);
            // The session's fetch adds Authorization, a reserved request header.
            const headers = createApiRequestHeaders(options.header);
            const body = await resolveApiRequestBody(options.data, method, headers, dependencies.io);
            applyApiIdempotencyKey(headers, method, options.idempotencyKey, options.idempotency);
            const headerSecrets = collectSensitiveHeaderValues(headers, options.header);
            // Read when needed, not once: a person's access token may be minted or renewed while the request is sent.
            const getSecrets = (): string[] => [...headerSecrets, ...session.secrets];
            const idempotencyKey = headers.get('Idempotency-Key') ?? undefined;
            const requestInit: RequestInit = { method, headers };
            if (body !== undefined) requestInit.body = body;

            const output = options.outputFile === undefined ? undefined : await reserveResponseFile(dependencies.io, options.outputFile);
            const fileRedactor = createSecretByteRedactor(getSecrets);
            const successfulBody =
                output === undefined
                    ? undefined
                    : {
                          successfulBodyWriter: (chunk: Uint8Array) => output.write(fileRedactor.redact(chunk)),
                          maximumSuccessfulBodyBytes: MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES,
                      };
            let response: CliHttpResponse;
            try {
                const rawResponse = isMutation
                    ? await sendIdempotentMutation({
                          fetchImplementation: session.fetch,
                          url: requestUrl,
                          init: requestInit,
                          get secrets() {
                              return getSecrets();
                          },
                          idempotencyKey,
                          successfulBody,
                      })
                    : await sendApiRequest(session.fetch, requestUrl, requestInit, { ...successfulBody, retryableTransportFailure: true });
                const classificationOptions = {
                    secrets: getSecrets(),
                    credentialKind: session.kind,
                    idempotencyKey,
                    allowRetry: !isMutation || idempotencyKey !== undefined,
                };
                response = classifyRawApiResponse(rawResponse, classificationOptions, dependencies.io);
            } catch (cause) {
                await output?.abort();
                throw cause;
            }
            try {
                if (output === undefined) {
                    await writeRawApiResponse(dependencies.io, response, options.format);
                } else {
                    await output.write(fileRedactor.finish());
                    await output.complete();
                }
            } catch (cause) {
                await output?.abort();
                if (!isMutation) throw cause;
                throw createAppliedMutationOutputFailure(cause, response, idempotencyKey);
            }
        });

    suppressHelpSubcommands(program);
}

/** Opens the file a successful response is written to, before the request is sent. */
async function reserveResponseFile(io: CliCommandDependencies['io'], outputFile: string): Promise<RawCommandOutputReservation> {
    try {
        return await reserveRawCommandOutput(io, outputFile);
    } catch (cause) {
        if (cause instanceof CliExit) throw cause;
        throw new CliExit(`CLI output file could not be created: ${outputFile}`, 1, { code: 'CLI_OUTPUT_WRITE_FAILED', cause });
    }
}

/**
 * Prints an HTTP failure's body as the server sent it and keeps its classified exit. The standard envelope is
 * left to report a failure with no body, or one whose body repeats a secret.
 */
function classifyRawApiResponse(
    response: CliHttpResponse,
    options: ClassifyApiResponseOptions & { readonly secrets: readonly string[] },
    io: CliCommandDependencies['io'],
): CliHttpResponse {
    try {
        return classifyApiResponse(response, options);
    } catch (cause) {
        if (!(cause instanceof CliExit)) throw cause;
        const repeatsSecret = redactApiResponseBody(response, options.secrets) !== response;
        if (response.rawText === '' || repeatsSecret) throw cause;
        try {
            writeRawCliResponseBody(io, response);
        } catch {
            // The body cannot be shown, so the classified failure is what is left to report.
            throw cause;
        }
        throw markCliFailureOutputWritten(cause);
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

/** Emits a shape-only raw API request preview without credentials or network access. */
async function writeApiDryRun(
    method: string,
    requestPath: string,
    options: ApiCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const apiRootUrl = resolveModemOrigins(dependencies.io).apiUrl;
    const requestUrl = resolveApiRequestUrl(apiRootUrl, requestPath, options.query);
    const headers = createApiRequestHeaders(options.header);
    const body = await resolveApiRequestBody(options.data, method, headers, dependencies.io);
    const safeBody = createSafeDryRunBody(headers, body);
    const requestPathname = requestUrl.pathname.slice(apiRootUrl.pathname.length);
    const request: ApiDryRunRequestPayload = {
        method,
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

/** Represents every schema-less raw request body only by a finite kind, byte count, and digest. */
function createSafeDryRunBody(headers: Headers, body: Uint8Array | undefined): SafeDryRunBody | undefined {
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

/** Conventional credential-bearing header names, whose values never reach CLI output. */
const SENSITIVE_HEADER_NAME_PATTERN = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

/** Splits one validated `Name: value` header option into its trimmed name and value. */
function parseHeaderEntry(headerEntry: string): [string, string] {
    const separatorIndex = headerEntry.indexOf(':');
    return [headerEntry.slice(0, separatorIndex).trim(), headerEntry.slice(separatorIndex + 1).trim()];
}

/**
 * Collects the credential-bearing request header values to redact from the response. Repeated headers contribute
 * both their combined value and each original entry. Paths, query values, and bodies are ordinary data.
 */
function collectSensitiveHeaderValues(headers: Headers, originalHeaderEntries: readonly string[]): string[] {
    const values = [...headers.entries(), ...originalHeaderEntries.map(parseHeaderEntry)]
        .filter(([name, value]) => SENSITIVE_HEADER_NAME_PATTERN.test(name) && value.length >= MIN_REDACTABLE_HEADER_VALUE_CHARACTERS)
        .map(([, value]) => value);
    return [...new Set(values)];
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
