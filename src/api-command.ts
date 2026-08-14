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
    type CliOutputFormat,
} from './cli-output.ts';
import { assertCommandOutputWritable, reserveRawCommandOutput, writeBoundedCommandPayload } from './command-output.ts';
import { classifyApiResponse, sendApiRequest, type CliHttpResponse } from './http-transport.ts';
import { applyApiIdempotencyKey } from './idempotency-key.ts';
import { createAppliedMutationOutputFailure, executeIdempotentMutation } from './mutation-executor.ts';
import { assertExpectedOrganizationId, resolveCredentialOrganization } from './organization-binding.ts';
import { createRawApiRecoveryManifest, readRawApiRecoveryManifest, type RawApiRecoveryManifest } from './raw-api-recovery.ts';
import { removeRecoveryInputReference, type RecoveryInputReference } from './recovery-input.ts';
import { resolveApiRequestBody } from './request-body.ts';
import { createApiRequestHeaders } from './request-headers.ts';
import { resolveApiRequestUrl } from './request-url.ts';
import { redactDecodedJsonSecrets, summarizeOpaqueBody } from './secret-redaction.ts';
import { registerSkillCommand } from './skill-command.ts';

const methodSchema = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Package version rendered by `modem --version` and structured request plans. */
export const MODEM_CLI_VERSION = packageMetadata.version;
/** Version of the machine-readable command and recovery-step contract. */
export const MODEM_COMMAND_SPEC_VERSION = '1';

interface ApiCommandOptions {
    readonly data?: string;
    readonly dataSha256?: string;
    readonly header: string[];
    readonly query: string[];
    readonly idempotencyKey?: string;
    readonly replayFile?: string;
    readonly replaySha256?: string;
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
        .option('--data-sha256 <digest>', 'require resolved request body bytes to match SHA-256')
        .option('--replay-file <path>', 'secure request manifest emitted by a prior recovery step')
        .option('--replay-sha256 <digest>', 'require recovery manifest bytes to match SHA-256')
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
            let expectedOrganizationId = execution.expectedOrgId;
            if (isMutation) {
                const identity = await resolveCredentialOrganization(dependencies.fetchImplementation, credential);
                assertExpectedOrganizationId(expectedOrganizationId, identity.organization.id);
                expectedOrganizationId = identity.organization.id;
            }
            const requestUrl = resolveApiRequestUrl(new URL(MODEM_PRODUCTION_API_URL), execution.path, execution.query);
            const headers = createApiRequestHeaders(execution.header, credential);
            const body =
                execution.bodyFromManifest === undefined
                    ? await resolveApiRequestBody(options.data, execution.method, headers, dependencies.io, options.dataSha256)
                    : execution.bodyFromManifest;
            applyApiIdempotencyKey(
                headers,
                execution.method,
                execution.idempotencyKey ?? options.idempotencyKey,
                execution.idempotency,
            );
            const idempotencyKey = headers.get('Idempotency-Key') ?? undefined;
            const recoveryReference = isMutation
                ? await createRawApiRecoveryManifest(
                      dependencies.io,
                      createRawApiRecoveryState(execution, body, idempotencyKey),
                  )
                : undefined;
            const retryStep =
                recoveryReference === undefined
                    ? undefined
                    : {
                          action: 'retry_request',
                          argv: createRawApiReplayArgv(
                              execution.method,
                              recoveryReference,
                              options.outputFile,
                              expectedOrganizationId,
                          ),
                      };
            const appliedReplayStep =
                recoveryReference === undefined
                    ? undefined
                    : {
                          action: 'replay_request',
                          argv: createRawApiReplayArgv(execution.method, recoveryReference, undefined, expectedOrganizationId),
                      };
            const requestInit: RequestInit = {
                method: execution.method,
                headers,
                ...(body === undefined ? {} : { body }),
            };
            const streamedOutput =
                !isMutation && options.outputFile !== undefined
                    ? await reserveRawCommandOutput(dependencies.io, options.outputFile)
                    : undefined;
            let response: CliHttpResponse;
            try {
                response = isMutation
                    ? await executeIdempotentMutation({
                          fetchImplementation: dependencies.fetchImplementation,
                          url: requestUrl,
                          init: requestInit,
                          secrets: [credential.reveal()],
                          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
                          ...(retryStep === undefined ? {} : { retryStep }),
                      })
                    : classifyApiResponse(
                          await sendApiRequest(dependencies.fetchImplementation, requestUrl, requestInit, {
                              ...(streamedOutput === undefined ? {} : { successfulBodyWriter: streamedOutput.write }),
                          }),
                          { secrets: [credential.reveal()] },
                      );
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
                        ...(response.parsedBody === undefined ? { rawContents: response.rawText } : {}),
                        response,
                        format: options.format,
                        outputFile: options.outputFile,
                    });
                }
                if (recoveryReference !== undefined) {
                    await removeRecoveryInputReference(dependencies.io, recoveryReference).catch(() => undefined);
                }
            } catch (cause) {
                if (!isMutation) throw cause;
                throw createAppliedMutationOutputFailure(cause, response, idempotencyKey, appliedReplayStep);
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
        return {
            method,
            path: requestPath,
            query: options.query,
            header: options.header,
            ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
            ...(options.expectedOrgId === undefined ? {} : { expectedOrgId: options.expectedOrgId }),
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
    const manifest = await readRawApiRecoveryManifest(dependencies.io, options.replayFile, options.replaySha256);
    return {
        method: manifest.method,
        path: manifest.path,
        query: manifest.query,
        header: manifest.headers,
        ...(manifest.body === undefined ? {} : { bodyFromManifest: manifest.body }),
        ...(manifest.idempotency_key === undefined ? {} : { idempotencyKey: manifest.idempotency_key }),
        ...(options.expectedOrgId === undefined ? {} : { expectedOrgId: options.expectedOrgId }),
        idempotency: manifest.automatic_idempotency,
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
    const recoveryReference = await createRawApiRecoveryManifest(
        dependencies.io,
        createRawApiRecoveryState(execution, body, idempotencyKey),
    );
    const safeBody = createSafeDryRunBody(headers, body);
    const payload = {
        ok: true,
        dry_run: true,
        sent: false,
        metadata: { cli_version: MODEM_CLI_VERSION, command_spec_version: MODEM_COMMAND_SPEC_VERSION },
        request: {
            method: execution.method,
            url: redactSensitiveUrlParameters(requestUrl).toString(),
            headers: Object.fromEntries(
                [...headers.entries()].map(([name, value]) => [name, isSensitiveHeaderName(name) ? '[REDACTED]' : value]),
            ),
            ...(safeBody === undefined ? {} : { body: safeBody }),
        },
        recovery_input: recoveryReference,
        next_steps: [
            {
                action: 'execute_request',
                argv: createRawApiReplayArgv(
                    execution.method,
                    recoveryReference,
                    options.outputFile,
                    execution.expectedOrgId,
                ),
            },
        ],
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
        ...(body === undefined ? {} : { body }),
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
        automatic_idempotency: execution.idempotency,
    };
}

/** Builds executable raw API argv that references a digest-bound private manifest, never resolved request values. */
function createRawApiReplayArgv(
    method: string,
    recoveryReference: RecoveryInputReference,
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
        ...(expectedOrganizationId === undefined ? [] : ['--expected-org-id', expectedOrganizationId]),
        ...(outputFile === undefined ? [] : ['--output-file', outputFile]),
        '--format',
        'json',
    ];
}

/** Shows valid JSON only after decoded field redaction; malformed and opaque bodies become digest metadata. */
function createSafeDryRunBody(headers: Headers, body: string | undefined): unknown {
    if (body === undefined) return undefined;
    const mediaType = headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType === 'application/json' || mediaType?.endsWith('+json')) {
        try {
            return redactDecodedJsonSecrets(JSON.parse(body), []);
        } catch {
            return summarizeOpaqueBody(headers, body);
        }
    }
    return summarizeOpaqueBody(headers, body);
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
