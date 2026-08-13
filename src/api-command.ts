import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import packageMetadata from '../package.json' with { type: 'json' };
import { registerAgentCommands } from './agent-commands.ts';
import { registerArtifactCommand } from './artifact-command.ts';
import { registerAuthCommands } from './auth-command.ts';
import { MODEM_PRODUCTION_API_URL, resolveCliCredential } from './cli-config.ts';
import type { CliCommandDependencies } from './cli-dependencies.ts';
import { CliExit } from './cli-errors.ts';
import {
    applyJsonFormatAlias,
    createCommanderOutput,
    parseCliOutputFormat,
    writeJsonPayload,
    writeSuccessfulCliResponse,
    type CliOutputFormat,
} from './cli-output.ts';
import { assertCommandOutputWritable, writeBoundedCommandPayload } from './command-output.ts';
import { classifyApiResponse, sendApiRequest } from './http-transport.ts';
import { applyApiIdempotencyKey } from './idempotency-key.ts';
import { resolveApiRequestBody } from './request-body.ts';
import { createApiRequestHeaders } from './request-headers.ts';
import { resolveApiRequestUrl } from './request-url.ts';
import { registerSkillCommand } from './skill-command.ts';

const methodSchema = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Package version rendered by `modem --version` and structured request plans. */
export const MODEM_CLI_VERSION = packageMetadata.version;
/** Version of the machine-readable command and recovery-step contract. */
export const MODEM_COMMAND_SPEC_VERSION = '1';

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
  modem commands topics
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
        .option('-H, --header <header>', 'request header', collectOption, [])
        .option('-q, --query <query>', 'query key=value', collectOption, [])
        .option('--idempotency-key <key>', 'explicit idempotency key')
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
                    nextSteps: [{ action: 'use_json_output', argv: createApiExecutionArgv(method, path, options) }],
                });
            }
            if (options.dryRun) {
                await writeApiDryRun(method, path, options, dependencies);
                return;
            }
            // Same rule as the generated commands: refuse a doomed output destination before the request is sent.
            await assertCommandOutputWritable(dependencies.io, options.outputFile);
            const credential = await resolveCliCredential(dependencies.io);
            const requestUrl = resolveApiRequestUrl(new URL(MODEM_PRODUCTION_API_URL), path, options.query);
            const headers = createApiRequestHeaders(options.header, credential);
            const body = await resolveApiRequestBody(options.data, method, headers, dependencies.io);
            applyApiIdempotencyKey(headers, method, options.idempotencyKey, options.idempotency);
            const response = classifyApiResponse(
                await sendApiRequest(dependencies.fetchImplementation, requestUrl, {
                    method,
                    headers,
                    ...(body === undefined ? {} : { body }),
                }),
                { secrets: [credential.reveal()] },
            );
            if (response.parsedBody === undefined) {
                writeSuccessfulCliResponse(dependencies.io, response, options.format);
            } else {
                await writeBoundedCommandPayload(dependencies.io, {
                    payload: response.parsedBody,
                    response,
                    format: options.format,
                    outputFile: options.outputFile,
                });
            }
        });

    restoreHelpSubcommands(program);
    return program;
}

/**
 * Restores Commander's implicit help command for every command group in the completed tree.
 *
 * Commander suppresses a parent's help subcommand when that parent has an action handler. Modem's
 * groups deliberately use actions so bare invocations print help with exit 0, so opt every command
 * with children back into the standard `help [command]` behavior before parsing begins.
 */
function restoreHelpSubcommands(command: Command): void {
    if (command.commands.length === 0) return;
    command.helpCommand(true);
    for (const childCommand of command.commands) restoreHelpSubcommands(childCommand);
}

/** Emits the raw API request assembled exactly as execution would, without resolving credentials or sending network traffic. */
async function writeApiDryRun(
    method: string,
    requestPath: string,
    options: ApiCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const requestUrl = resolveApiRequestUrl(new URL(MODEM_PRODUCTION_API_URL), requestPath, options.query);
    const headers = createApiRequestHeaders(options.header);
    const body = await resolveApiRequestBody(options.data, method, headers, dependencies.io);
    applyApiIdempotencyKey(headers, method, options.idempotencyKey, options.idempotency);
    const idempotencyKey = headers.get('Idempotency-Key');
    const executeArgv = createApiExecutionArgv(method, requestPath, options, idempotencyKey ?? undefined);
    const parsedBody = headers.get('Content-Type')?.startsWith('application/json') && body !== undefined ? JSON.parse(body) : body;
    const payload = {
        ok: true,
        dry_run: true,
        sent: false,
        metadata: { cli_version: MODEM_CLI_VERSION, command_spec_version: MODEM_COMMAND_SPEC_VERSION },
        request: {
            method,
            url: redactSensitiveUrlParameters(requestUrl).toString(),
            headers: Object.fromEntries(
                [...headers.entries()].map(([name, value]) => [name, isSensitiveHeaderName(name) ? '[REDACTED]' : value]),
            ),
            ...(parsedBody === undefined ? {} : { body: redactSensitiveBodyFields(parsedBody) }),
        },
        next_steps: [{ action: 'execute_request', argv: executeArgv }],
    };
    writeJsonPayload(dependencies.io, payload, options.format);
}

/** Builds executable raw API argv while replacing dry-run and JSONL controls with a safe JSON execution format. */
function createApiExecutionArgv(
    method: string,
    requestPath: string,
    options: ApiCommandOptions,
    reusableIdempotencyKey = options.idempotencyKey,
): string[] {
    return [
        'modem',
        'api',
        method,
        requestPath,
        ...options.query.flatMap((query) => ['--query', redactSensitiveOptionEntry(query, '=', SENSITIVE_NAME_PATTERN)]),
        ...options.header.flatMap((header) => ['--header', redactSensitiveOptionEntry(header, ':', SENSITIVE_HEADER_NAME_PATTERN)]),
        ...(options.data === undefined ? [] : ['--data', redactSensitiveBodyOption(options.data)]),
        ...(options.idempotency === false
            ? ['--no-idempotency']
            : reusableIdempotencyKey === undefined
              ? []
              : ['--idempotency-key', reusableIdempotencyKey]),
        ...(options.outputFile === undefined ? [] : ['--output-file', options.outputFile]),
        '--format',
        'json',
    ];
}

/** Conventional credential-bearing query parameter and body field names. Shared so the URL, the body, and the argv agree. */
const SENSITIVE_NAME_PATTERN = /(?:api[_-]?key|authorization|credential|password|secret|token)/iu;

/** Conventional credential-bearing header names. `cookie` only ever appears as a header. */
const SENSITIVE_HEADER_NAME_PATTERN = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

/** Redacts conventional credential query parameters from a dry-run request URL. */
function redactSensitiveUrlParameters(requestUrl: URL): URL {
    const redactedUrl = new URL(requestUrl);
    for (const name of [...redactedUrl.searchParams.keys()]) {
        if (SENSITIVE_NAME_PATTERN.test(name)) {
            redactedUrl.searchParams.set(name, '[REDACTED]');
        }
    }
    return redactedUrl;
}

/** Identifies conventional credential-bearing headers for dry-run display. */
function isSensitiveHeaderName(name: string): boolean {
    return SENSITIVE_HEADER_NAME_PATTERN.test(name);
}

/**
 * Redacts a repeated `key=value` / `Name: value` option before it is echoed into a recovery argv.
 *
 * The dry-run `request` block redacts these already, but the reusable argv beside it was copying the
 * raw option through — so a secret passed as `--query access_token=…` or `--header X-Api-Key: …`
 * still reached structured output, which agents paste into logs and transcripts. The name is kept so
 * the reader can see exactly which option to re-supply.
 */
function redactSensitiveOptionEntry(entry: string, separator: ':' | '=', sensitiveNamePattern: RegExp): string {
    const separatorIndex = entry.indexOf(separator);
    // A malformed entry has no name to classify; the command rejects it on execution either way.
    if (separatorIndex <= 0) return entry;
    const name = entry.slice(0, separatorIndex).trim();
    if (!sensitiveNamePattern.test(name)) return entry;
    return separator === ':' ? `${name}: [REDACTED]` : `${name}=[REDACTED]`;
}

/**
 * Recursively replaces credential-shaped fields so a dry-run body can be shown without echoing secrets.
 *
 * The plan redacts the URL and the headers, which left the body as the one place a `password` or
 * `api_key` still reached stdout verbatim. Only the value is replaced, so the shape of the request
 * stays reviewable — the whole point of a dry run. A body the user gave an explicit non-JSON
 * Content-Type arrives here as an opaque string with no field names to classify, so it passes through.
 */
function redactSensitiveBodyFields(body: unknown): unknown {
    if (Array.isArray(body)) return body.map((entry: unknown) => redactSensitiveBodyFields(entry));
    if (body === null || typeof body !== 'object') return body;
    return Object.fromEntries(
        Object.entries(body).map(([name, value]) => [
            name,
            SENSITIVE_NAME_PATTERN.test(name) ? '[REDACTED]' : redactSensitiveBodyFields(value),
        ]),
    );
}

/**
 * Redacts a `--data` JSON literal before it is echoed into a recovery argv.
 *
 * `@file` and `-` name a source instead of carrying the value, so they stay runnable as written. An
 * ordinary literal is returned byte-for-byte and only re-serialized when a field was actually
 * redacted, so a body with nothing credential-shaped is still copy-pasteable.
 */
function redactSensitiveBodyOption(data: string): string {
    if (data === '-' || data.startsWith('@')) return data;
    let parsedData: unknown;
    try {
        parsedData = JSON.parse(data);
    } catch {
        return data;
    }
    const redactedData = JSON.stringify(redactSensitiveBodyFields(parsedData));
    return redactedData === JSON.stringify(parsedData) ? data : redactedData;
}

/** Accumulates repeatable header and query options without mutating Commander defaults. */
function collectOption(value: string, previous: string[]): string[] {
    return [...previous, value];
}

/** Normalizes and validates the constrained set of supported HTTP methods. */
function parseMethod(value: string): string {
    const result = methodSchema.safeParse(value.toUpperCase());
    if (!result.success) {
        throw new InvalidArgumentError('supported methods are GET, HEAD, POST, PUT, PATCH, and DELETE');
    }
    return result.data;
}
