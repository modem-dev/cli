import { type Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { resolveCliSession, type CliSession } from '../auth/cli-session.ts';
import { setMissingSubcommandFailure } from '../command-routing.ts';
import { createIntegrationListRenderer, registerIntegrationConnectCommand } from '../commands/integrations-command.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { classifyApiResponse, sendApiRequest, type CliHttpResponse } from '../http/http-transport.ts';
import { applyApiIdempotencyKey, assertApiIdempotencyControls } from '../http/idempotency-key.ts';
import { createAppliedMutationOutputFailure, executeIdempotentMutation } from '../http/mutation-executor.ts';
import { applyJsonFormatAlias, parseCliOutputFormat, writeJsonPayload, type CliSuccessMeta } from '../output/cli-output.ts';
import { assertCommandOutputWritable, writeCommandPayload } from '../output/command-output.ts';
import { addJqOutputOption } from '../output/jq-output.ts';
import { FORMAT_OPTION_DESCRIPTION, LIST_FORMAT_OPTION_DESCRIPTION } from '../output/output-options.ts';
import { readJsonObjectInput } from '../request/json-object-input.ts';
import { resolveApiRequestUrl } from '../request/request-url.ts';
import { summarizeOpaqueBody } from '../safety/secret-redaction.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { BUNDLED_AGENT_CATALOG_SPEC, type AgentCatalogSpec } from './agent-catalog-spec.ts';
import {
    agentJsonObjectSchema,
    agentJsonValueSchema,
    assertAgentResponseJsonWithinBudget,
    describeCommandNextStep,
    type AgentCommandOptions,
    type AgentJsonObject,
    type AgentJsonValue,
} from './agent-command-invocation.ts';
import { registerAgentCommandDescription, registerAgentCommandDiscovery } from './agent-discovery.ts';
import {
    addListDashboardUrls,
    addObjectDashboardUrl,
    createHistoryTruncationAnnotation,
    readBatchMutationOutcome,
    supportsDashboardUrl,
    type BatchMutationOutcome,
} from './agent-response.ts';
import { assertAgentCommandInput, assertAgentCommandPathParameter, precompileAgentCommandValidators } from './command-input-validation.ts';
import {
    deriveAgentCatalog,
    findTopicArchiveDefinition,
    TOPIC_ARCHIVE_OPERATION_ID,
    type AgentCatalog,
    type AgentCommandDefinition,
} from './openapi-command-catalog.ts';
import {
    registerTopicDashboardCommands,
    resolveTopicDashboardLocation,
    TOPIC_ORGANIZATION_OPTION_DESCRIPTION,
    type TopicDashboardLocation,
} from './topic-dashboard-command.ts';

/** The list operation whose rows `integrations connect` and onboarding act on. */
const INTEGRATIONS_LIST_OPERATION_ID = 'integrations.list';
/** Maximum total response bytes retained while following every pagination page. */
const MAX_ALL_PAGES_RESPONSE_BYTES = 64 * 1024 * 1024;

const positiveIntegerSchema = z.coerce.number().int().positive();
const paginatedEnvelopeSchema = z
    .object({
        data: z.array(agentJsonValueSchema),
        totalCount: z.number().int().nonnegative(),
        page: z.number().int().positive(),
        limit: z.number().int().positive(),
    })
    .catchall(agentJsonValueSchema);
/** What is left of a query input value once objects, arrays and null have been handled. */
const agentQueryScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
interface TopicArchiveInput {
    readonly archived: true;
    readonly archivedReason: string;
}

const topicArchiveReasonOptionSchema = z.string().optional();

interface AgentRequestPlan {
    readonly url: URL;
    readonly headers: Headers;
    readonly body?: string;
}

/** One completed request plus the key that makes repeating it safe. */
interface AgentRequestOutcome {
    readonly response: CliHttpResponse;
    readonly idempotencyKey?: string;
}

/** Everything one generated command run works with once its input is validated. */
interface AgentRequestContext {
    readonly definition: AgentCommandDefinition;
    readonly requestPath: string;
    readonly options: AgentCommandOptions;
    readonly session: CliSession;
    readonly dependencies: CliCommandDependencies;
    /** Where topic links point, when `--include-url` asked for them. */
    readonly dashboardLocation: TopicDashboardLocation | undefined;
}

/**
 * Registers discovery, schema inspection and the generated resource commands.
 *
 * Call this after every hand-written root command is registered: the names already on `program` are the ones
 * a spec operation cannot claim, so an operation that derives one is excluded instead of registered twice.
 */
export function registerAgentCommands(program: Command, dependencies: CliCommandDependencies): void {
    const readCatalog = (): AgentCatalog => {
        if (catalog instanceof CliExit) throw catalog;
        return catalog;
    };
    registerAgentCommandDiscovery(program, dependencies, readCatalog);
    registerAgentCommandDescription(program, dependencies, readCatalog);
    const catalog = loadAgentCatalog(dependencies.catalogSpec ?? BUNDLED_AGENT_CATALOG_SPEC, readRegisteredCommandNames(program));
    const definitions = catalog instanceof CliExit ? [] : catalog.definitions;

    const resourceCommands = new Map<string, Command>();
    for (const definition of definitions) {
        if (definition.action === undefined) {
            registerAgentEndpointCommand(program, definition, dependencies);
            continue;
        }

        let resourceCommand = resourceCommands.get(definition.resource);
        if (resourceCommand === undefined) {
            resourceCommand = createResourceCommand(program, definition.resource);
            resourceCommands.set(definition.resource, resourceCommand);
        }
        const command = registerAgentEndpointCommand(resourceCommand, definition, dependencies);
        if (definition.operationId === TOPIC_ARCHIVE_OPERATION_ID) addTopicArchiveReasonOption(command);
    }

    const integrationsCommand = resourceCommands.get('integrations') ?? createResourceCommand(program, 'integrations');
    registerIntegrationConnectCommand(integrationsCommand, dependencies);

    const topicsCommand = resourceCommands.get('topics') ?? createResourceCommand(program, 'topics');
    registerTopicDashboardCommands(topicsCommand, dependencies);
    if (catalog instanceof CliExit) {
        const notice = `\nThe generated commands are missing. ${renderTerminalSafeText(catalog.message)}\n`;
        for (const parent of [program, integrationsCommand, topicsCommand]) {
            setMissingSubcommandFailure(parent, catalog);
            parent.addHelpText('after', notice);
        }
        return;
    }
    const topicArchiveDefinition = findTopicArchiveDefinition(catalog);
    if (topicArchiveDefinition !== undefined) registerTopicUnarchiveCommand(topicsCommand, topicArchiveDefinition, dependencies);
}

/**
 * Derives the catalog, or returns why the spec is unusable. The failure is returned because only commands that
 * need the catalog should report it: signing in, `status` and `--version` work without one.
 */
function loadAgentCatalog(spec: AgentCatalogSpec | CliExit, builtInCommandNames: ReadonlySet<string>): AgentCatalog | CliExit {
    if (spec instanceof CliExit) return spec;
    try {
        const catalog = deriveAgentCatalog(spec, builtInCommandNames);
        // An override is compiled whole so a schema Ajv refuses fails here, not when someone runs that one
        // command. The bundled spec's schemas are proven to compile by the test suite, and compiling them all
        // on every invocation would be slow.
        if (spec.source === 'local_file') precompileAgentCommandValidators(catalog.definitions);
        return catalog;
    } catch (cause) {
        if (!(cause instanceof CliExit)) throw cause;
        return spec.path === undefined ? cause : nameCatalogFile(cause, spec.path);
    }
}

/** Adds the file a catalog failure is about to its message and details. */
function nameCatalogFile(failure: CliExit, specPath: string): CliExit {
    const details = agentJsonObjectSchema.safeParse(failure.safeDetails).data;
    const reason = z.string().safeParse(details?.reason).data;
    return new CliExit(`${failure.message}: ${specPath}${reason === undefined ? '' : ` (${reason})`}`, failure.exitCode, {
        code: failure.code,
        safeDetails: { path: specPath, ...details },
        fieldIssues: failure.fieldIssues,
        cause: failure,
    });
}

/** Reads every root name and alias `program` already answers to, including the positional `help` Commander adds itself. */
function readRegisteredCommandNames(program: Command): ReadonlySet<string> {
    return new Set(['help', ...program.commands.flatMap((command) => [command.name(), ...command.aliases()])]);
}

/** Creates one noun-first resource group whose bare invocation prints the actions registered beneath it. */
function createResourceCommand(program: Command, resource: string): Command {
    const resourceCommand = program.command(resource).description(`Work with Modem ${resource}`);
    resourceCommand.action(() => resourceCommand.outputHelp());
    return resourceCommand;
}

/** Adds the output controls every generated command shares. */
function addSharedCommandOptions(command: Command, formatDescription: string): Command {
    return addJqOutputOption(
        command
            .option('--format <format>', formatDescription, parseCliOutputFormat)
            .option('--json', 'alias for --format json')
            .option('--output-file <path>', 'write the complete output to this new mode-0600 file; do not commit blindly')
            .hook('preAction', applyJsonFormatAlias),
    );
}

/** Adds the write-safety controls shared by generated mutations and `topics unarchive`. */
function addMutationOptions(command: Command): Command {
    return command
        .option('--idempotency-key <key>', 'idempotency key; to repeat a failed write safely, pass the key its failure reported')
        .option('--no-idempotency', 'disable automatic idempotency keys')
        .option('--dry-run', 'validate the request offline and print a non-sensitive validation receipt');
}

/** Registers one generated endpoint beneath either the root command or a resource command, returning it for sugar. */
function registerAgentEndpointCommand(
    parentCommand: Command,
    definition: AgentCommandDefinition,
    dependencies: CliCommandDependencies,
): Command {
    const commandName = definition.action ?? definition.resource;
    const command = parentCommand.command(commandName).description(definition.description).summary(definition.helpSummary);
    const pathParameter = definition.pathParameters[0];
    if (pathParameter !== undefined) {
        command.argument(`<${pathParameter.name}>`, `${pathParameter.name} path identifier`);
    }

    if (definition.inputDestination !== 'none') {
        const inputDescription =
            definition.inputDestination === 'query'
                ? 'schema-known JSON object (@file or - accepted; see modem describe) for query input'
                : 'schema-known JSON object (@file or - accepted; see modem describe) for the request body';
        if (definition.inputRequired) command.requiredOption('--input <value>', `${inputDescription} (required)`);
        else if (definition.defaultInput === undefined) command.option('--input <value>', inputDescription);
        else command.option('--input <value>', `${inputDescription} (default: ${JSON.stringify(definition.defaultInput)})`);
    }

    addSharedCommandOptions(command, definition.paginated ? LIST_FORMAT_OPTION_DESCRIPTION : FORMAT_OPTION_DESCRIPTION);

    if (supportsDashboardUrl(definition)) {
        command
            .option('--include-url', 'add the Modem dashboard URL to each topic')
            .option('--org <slug>', TOPIC_ORGANIZATION_OPTION_DESCRIPTION);
    }
    if (definition.sideEffect === 'mutation') addMutationOptions(command);
    if (definition.paginated) {
        command
            .option(
                '--page <number>',
                describePaginationOption(definition.inputSchema, 'page', 'page number for one-page reads'),
                parsePositiveInteger,
            )
            .option('--limit <number>', describePaginationOption(definition.inputSchema, 'limit', 'page size'), parsePositiveInteger)
            .option('--all', 'fetch every page in one JSON result');
    }
    if (pathParameter === undefined) {
        command.action(async (options: AgentCommandOptions) => {
            await executeAgentEndpointCommand(definition, undefined, options, dependencies);
        });
    } else {
        command.action(async (pathId: string, options: AgentCommandOptions) => {
            await executeAgentEndpointCommand(definition, pathId, options, dependencies);
        });
    }
    return command;
}

/**
 * Adds the `--reason` shorthand to the generated `topics archive` command.
 * The shorthand is rewritten into the `--input` the operation takes before the command runs.
 */
function addTopicArchiveReasonOption(archiveCommand: Command): void {
    archiveCommand
        .option('--reason <reason>', 'archive reason; shorthand for --input \'{"archived":true,"archivedReason":"<reason>"}\'')
        .hook('preAction', (actionCommand) => {
            const reason = topicArchiveReasonOptionSchema.parse(actionCommand.getOptionValue('reason'));
            if (reason === undefined) return;
            if (actionCommand.getOptionValue('input') !== undefined) {
                throw new CliExit('--reason cannot be combined with --input; put archivedReason in the input object', 3, {
                    code: 'CLI_INPUT_CONFLICT',
                });
            }
            const input: TopicArchiveInput = { archived: true, archivedReason: reason };
            actionCommand.setOptionValue('input', JSON.stringify(input));
        });
}

/** Registers `topics unarchive`: the archive operation with `archived: false`. */
function registerTopicUnarchiveCommand(
    topicsCommand: Command,
    archiveDefinition: AgentCommandDefinition,
    dependencies: CliCommandDependencies,
): void {
    addMutationOptions(
        addSharedCommandOptions(
            topicsCommand.command('unarchive').description(`Unarchive a topic through ${archiveDefinition.command}`),
            FORMAT_OPTION_DESCRIPTION,
        ),
    )
        .argument('<topicId>', 'topicId path identifier')
        .action(async (topicId: string, options: AgentCommandOptions) => {
            const input = JSON.stringify({ archived: false });
            await executeAgentEndpointCommand(archiveDefinition, topicId, { ...options, input }, dependencies);
        })
        .addHelpText('after', `\nCanonical equivalent:\n  modem ${archiveDefinition.command} <topicId> --input '{"archived":false}'\n`);
}

/** Executes one generated resource command through schema validation, shared transport, and bounded output. */
async function executeAgentEndpointCommand(
    definition: AgentCommandDefinition,
    pathId: string | undefined,
    options: AgentCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    if (options.format === 'jsonl' && (!definition.paginated || options.dryRun)) {
        throw new CliExit('JSONL output is available only for paginated list commands', 3, {
            code: 'CLI_JSONL_REQUIRES_RECORDS',
        });
    }

    const resolvedInput = await resolveAgentCommandInput(definition, options.input, dependencies);
    const input = applyPaginationOptions(definition, resolvedInput, options);
    assertAgentCommandInput(definition, input);
    assertAgentCommandPathParameter(definition, pathId);
    const dashboardLocation = options.includeUrl ? await resolveTopicDashboardLocation(options, dependencies) : undefined;
    const requestPath = resolveAgentCommandPath(definition, pathId);
    if (options.dryRun) {
        // The dry-run receipt follows normal output rules, so --output-file is validated and honored here.
        await assertCommandOutputWritable(dependencies.io, options.outputFile);
        await writeAgentDryRun(definition, requestPath, input, options, dependencies);
        return;
    }

    // Every output refusal this command can decide locally happens here, before any request is sent.
    await assertCommandOutputWritable(dependencies.io, options.outputFile);
    const session = await resolveCliSession(dependencies);
    const context: AgentRequestContext = { definition, requestPath, options, session, dependencies, dashboardLocation };
    if (definition.paginated && (options.all || options.format === 'jsonl')) {
        await executeAllPages(context, input);
        return;
    }

    const { response, idempotencyKey } = await sendClassifiedAgentRequest(context, input);
    try {
        await writeAgentCommandResponse(context, response, input);
    } catch (error) {
        throw createPostResponseMutationFailure(error, definition, response, idempotencyKey);
    }
}

/**
 * Preserves a completed mutation when any response processing or output step fails afterward.
 *
 * The server already applied the change, so the caller needs the outcome and the key it was sent with;
 * a repeat that minted a fresh key would apply the same change a second time.
 */
function createPostResponseMutationFailure(
    cause: unknown,
    definition: AgentCommandDefinition,
    response: CliHttpResponse,
    idempotencyKey: string | undefined,
): CliExit {
    const failure =
        cause instanceof CliExit
            ? cause
            : new CliExit(`Generated command response could not be processed for ${definition.command}`, 1, {
                  code: 'CLI_RESPONSE_PROCESSING_FAILED',
                  cause,
              });
    if (definition.sideEffect !== 'mutation' || failure.outputAlreadyWritten || failure.code === 'CLI_BATCH_PARTIAL_FAILURE') {
        return failure;
    }

    const canRepeat = failure.code !== 'CLI_BATCH_RESPONSE_INDETERMINATE';
    return createAppliedMutationOutputFailure(failure, response, idempotencyKey, canRepeat);
}

/**
 * Fetches a complete offset-paginated collection with a no-progress guard.
 *
 * JSONL writes each page as it arrives, so a failure can follow records already on stdout.
 */
async function executeAllPages(context: AgentRequestContext, input: AgentJsonObject | undefined): Promise<void> {
    const { definition, options, dependencies, dashboardLocation } = context;
    let nextPage = 1;
    let totalCount = 0;
    let finalLimit = options.limit ?? 0;
    let streamedCount = 0;
    let aggregateResponseBytes = 0;
    let finalResponse: CliHttpResponse;
    const allItems: AgentJsonValue[] = [];
    const streamJsonLines = options.format === 'jsonl' && options.outputFile === undefined;

    while (true) {
        throwIfStopped(dependencies.signal);
        const { response } = await sendClassifiedAgentRequest(context, { ...input, page: nextPage }).catch((cause: unknown) => {
            // A request the stop itself aborted reports the stop, not a network failure.
            throwIfStopped(dependencies.signal);
            throw cause;
        });
        assertAgentResponseJsonWithinBudget(getDecodedAgentResponseBody(response));
        aggregateResponseBytes = addAllPagesResponseBytes(aggregateResponseBytes, Buffer.byteLength(response.rawText));
        const envelope = parsePaginatedEnvelope(definition, response.parsedBody);
        const responseItems = dashboardLocation === undefined ? envelope.data : addListDashboardUrls(envelope.data, dashboardLocation);
        finalResponse = response;
        totalCount = envelope.totalCount;
        finalLimit = envelope.limit;

        // Reject a repeated or older page before its rows can be emitted or counted as progress.
        if (envelope.page < nextPage) {
            throw new CliExit(`Pagination stopped making progress at page ${envelope.page}`, 1, {
                code: 'CLI_PAGINATION_NO_PROGRESS',
            });
        }

        if (streamJsonLines) {
            for (const item of responseItems) {
                writeJsonPayload(dependencies.io, item, 'jsonl');
                streamedCount += 1;
            }
        } else {
            allItems.push(...responseItems);
        }

        // Count what was actually received, never what the envelope's page/limit implies: a short page
        // (the API computes totalCount and the rows in two unsynchronised queries) would otherwise make
        // the streaming path stop early and still report a complete collection.
        if ((streamJsonLines ? streamedCount : allItems.length) >= totalCount) break;
        if (envelope.data.length === 0) {
            throw new CliExit(`Pagination stopped making progress at page ${envelope.page}`, 1, {
                code: 'CLI_PAGINATION_NO_PROGRESS',
            });
        }
        nextPage = envelope.page + 1;
    }

    if (streamJsonLines) return;

    const outputOptions = {
        payload: allItems,
        meta: {
            operation_id: definition.operationId,
            pagination: { total_count: totalCount, page: 1, limit: finalLimit, pages_fetched: nextPage, complete: true },
        },
        response: finalResponse,
        format: options.format,
        outputFile: options.outputFile,
        jq: options.jq,
        itemCount: allItems.length,
        pagination: { totalCount, page: 1, limit: finalLimit, pagesFetched: nextPage, complete: true },
        renderText: definition.operationId === INTEGRATIONS_LIST_OPERATION_ID ? createIntegrationListRenderer(dependencies.io) : undefined,
    };
    await writeCommandPayload(dependencies.io, options.format === 'jsonl' ? { ...outputOptions, jsonLines: allItems } : outputOptions);
}

/** Ends the command once it has been told to stop, with the reason it was given when that is already a CLI failure. */
function throwIfStopped(signal: AbortSignal | undefined): void {
    if (signal?.aborted !== true) return;
    if (signal.reason instanceof CliExit) throw signal.reason;
    throw new CliExit('Stopped before the command finished', 1, { code: 'CLI_INTERRUPTED' });
}

/** Adds one page to the aggregate response budget and fails before retaining an oversized collection. */
export function addAllPagesResponseBytes(currentBytes: number, nextPageBytes: number, maximumBytes = MAX_ALL_PAGES_RESPONSE_BYTES): number {
    const totalBytes = currentBytes + nextPageBytes;
    if (totalBytes > maximumBytes) {
        throw new CliExit(`Paginated responses exceeded the ${maximumBytes}-byte aggregate limit`, 1, {
            code: 'CLI_PAGINATION_RESPONSE_TOO_LARGE',
            safeDetails: { maximum_body_bytes: maximumBytes, received_body_bytes: totalBytes },
        });
    }
    return totalBytes;
}

/** Validates the uniform public list envelope, which the CLI's pagination and JSONL handling both assume. */
function parsePaginatedEnvelope(
    definition: AgentCommandDefinition,
    payload: CliHttpResponse['parsedBody'],
): z.infer<typeof paginatedEnvelopeSchema> {
    const envelopeResult = paginatedEnvelopeSchema.safeParse(payload);
    if (!envelopeResult.success) {
        throw new CliExit(`Paginated response is invalid for ${definition.command}`, 1, {
            code: 'CLI_PAGINATION_RESPONSE_INVALID',
        });
    }
    return envelopeResult.data;
}

/** Sends one authenticated request assembled from a generated command descriptor, returning its idempotency key. */
async function sendClassifiedAgentRequest(
    { definition, requestPath, options, session, dependencies }: AgentRequestContext,
    input: AgentJsonObject | undefined,
): Promise<AgentRequestOutcome> {
    const request = createAgentRequestPlan(definition, requestPath, input, options, session.apiUrl);
    const idempotencyKey = request.headers.get('Idempotency-Key') ?? undefined;
    const requestInit: RequestInit = {
        method: definition.method,
        headers: request.headers,
    };
    if (request.body !== undefined) requestInit.body = request.body;
    if (dependencies.signal !== undefined) requestInit.signal = dependencies.signal;
    const response =
        definition.sideEffect === 'mutation'
            ? await executeIdempotentMutation({
                  fetchImplementation: session.fetch,
                  url: request.url,
                  init: requestInit,
                  secrets: session.secrets,
                  credentialKind: session.kind,
                  idempotencyKey,
              })
            : classifyApiResponse(await sendApiRequest(session.fetch, request.url, requestInit, { retryableTransportFailure: true }), {
                  secrets: session.secrets,
                  credentialKind: session.kind,
              });

    if (idempotencyKey === undefined) return { response };
    return { response, idempotencyKey };
}

/** Emits a no-network validation receipt: proof the request is valid, carrying none of its resolved values. */
async function writeAgentDryRun(
    definition: AgentCommandDefinition,
    requestPath: string,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    // Validate the caller's idempotency controls exactly as execution would (rejecting a malformed key or
    // --idempotency-key with --no-idempotency), then prove a bounded, deterministic request can be
    // constructed and discard it. Construction runs with idempotency disabled so no key is minted, and the
    // receipt exposes no resolved input, resource IDs, headers, request body, or idempotency key.
    assertApiIdempotencyControls(definition.method, options.idempotencyKey, options.idempotency ?? true);
    createAgentRequestPlan(
        definition,
        requestPath,
        input,
        { ...options, idempotency: false, idempotencyKey: undefined },
        resolveModemOrigins(dependencies.io).apiUrl,
    );
    await writeCommandPayload(dependencies.io, {
        payload: {
            dry_run: true,
            sent: false,
            tenant_binding: 'unavailable',
            concurrency_protection: 'unavailable',
            validation: {
                valid: true,
                checks: ['path_shape', 'input_shape', 'catalog_schema', 'semantic_constraints', 'option_conflicts', 'request_construction'],
            },
        },
        meta: { operation_id: definition.operationId },
        format: options.format,
        outputFile: options.outputFile,
        jq: options.jq,
    });
}

/** Assembles query/body/headers identically for dry-run and real execution. */
function createAgentRequestPlan(
    definition: AgentCommandDefinition,
    requestPath: string,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    apiUrl: URL,
): AgentRequestPlan {
    const queryEntries = definition.inputDestination === 'query' && input !== undefined ? serializeAgentQueryInput(input) : [];
    const url = resolveApiRequestUrl(apiUrl, requestPath, queryEntries);
    // Authentication headers are added by the session's fetch, never planned here, so a dry run cannot carry them.
    const headers = new Headers({ Accept: 'application/json' });
    const body = definition.inputDestination === 'body' && input !== undefined ? JSON.stringify(input) : undefined;
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    applyApiIdempotencyKey(headers, definition.method, options.idempotencyKey, options.idempotency ?? true);
    if (body === undefined) return { url, headers };
    return { url, headers, body };
}

/** Writes one response through JSONL list semantics and the shared command output. */
async function writeAgentCommandResponse(
    { definition, options, dependencies, dashboardLocation }: AgentRequestContext,
    response: CliHttpResponse,
    input: AgentJsonObject | undefined,
): Promise<void> {
    // A write may answer with nothing: its status alone says it was applied.
    const isEmptySuccess = response.rawText === '' && (definition.sideEffect === 'mutation' || response.status === 204);
    const responseBody = isEmptySuccess ? null : getDecodedAgentResponseBody(response);
    if (responseBody === undefined) {
        throw new CliExit(`Response is invalid for ${definition.command}`, 1, {
            code: 'CLI_RESPONSE_INVALID',
            safeDetails: summarizeOpaqueBody(response.headers, response.rawText),
        });
    }

    assertAgentResponseJsonWithinBudget(responseBody);
    const responsePayloadResult = agentJsonValueSchema.safeParse(responseBody);
    if (!responsePayloadResult.success) {
        throw new CliExit(`Response is invalid for ${definition.command}`, 1, {
            code: 'CLI_RESPONSE_INVALID',
        });
    }
    const responsePayload = responsePayloadResult.data;

    if (definition.paginated) {
        const envelope = parsePaginatedEnvelope(definition, response.parsedBody);
        const responseItems = dashboardLocation === undefined ? envelope.data : addListDashboardUrls(envelope.data, dashboardLocation);
        const outputOptions = {
            payload: responseItems,
            meta: {
                operation_id: definition.operationId,
                pagination: {
                    total_count: envelope.totalCount,
                    page: envelope.page,
                    limit: envelope.limit,
                    pages_fetched: 1,
                    complete: (envelope.page - 1) * envelope.limit + responseItems.length >= envelope.totalCount,
                },
            },
            response,
            format: options.format,
            outputFile: options.outputFile,
            jq: options.jq,
            // The one generated list with a purpose-built text form: onboarding reads it to see what is connected.
            renderText:
                definition.operationId === INTEGRATIONS_LIST_OPERATION_ID ? createIntegrationListRenderer(dependencies.io) : undefined,
            itemCount: responseItems.length,
            pagination: {
                totalCount: envelope.totalCount,
                page: envelope.page,
                limit: envelope.limit,
                pagesFetched: 1,
                complete: (envelope.page - 1) * envelope.limit + responseItems.length >= envelope.totalCount,
            },
        };
        await writeCommandPayload(
            dependencies.io,
            options.format === 'jsonl' ? { ...outputOptions, jsonLines: responseItems } : outputOptions,
        );
        return;
    }

    const batchOutcome = readBatchMutationOutcome(definition, input, responsePayload);
    if (batchOutcome !== undefined && batchOutcome.status !== 'complete') throw createBatchFailure(definition, response, batchOutcome);

    const historyAnnotation = createHistoryTruncationAnnotation(definition, responsePayload);
    const responseMeta: CliSuccessMeta = { operation_id: definition.operationId };
    if (batchOutcome !== undefined) responseMeta.batch_summary = batchOutcome.summary;
    if (historyAnnotation !== undefined) responseMeta.history = historyAnnotation;
    await writeCommandPayload(dependencies.io, {
        payload: dashboardLocation === undefined ? responsePayload : addObjectDashboardUrl(responsePayload, dashboardLocation),
        meta: responseMeta,
        response,
        format: options.format,
        outputFile: options.outputFile,
        jq: options.jq,
    });
}

/** Narrows the transport's compatibility seam to the JSON domain its decoder actually returns. */
function getDecodedAgentResponseBody(response: CliHttpResponse): AgentJsonValue | undefined {
    // SAFETY: `sendApiRequest` populates `parsedBody` only through the closed JSON decoder and otherwise returns undefined.
    return response.parsedBody as AgentJsonValue | undefined;
}

/** Converts a batch whose rows did not all succeed, or were not all answered for, into one failure with the server's rows. */
function createBatchFailure(
    definition: AgentCommandDefinition,
    response: CliHttpResponse,
    { status, detail }: Exclude<BatchMutationOutcome, { status: 'complete' }>,
): CliExit {
    if (status === 'indeterminate') {
        return new CliExit(`The response to ${definition.command} does not say what happened to every requested item`, 1, {
            code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
            safeDetails: { batch: detail },
        });
    }
    const failureCount = detail.summary.confirmed_failure_count;
    return new CliExit(`Batch mutation completed with ${failureCount} failed item${failureCount === 1 ? '' : 's'}`, 1, {
        code: 'CLI_BATCH_PARTIAL_FAILURE',
        status: response.status,
        requestId: response.headers.get('request-id') ?? response.headers.get('x-request-id') ?? undefined,
        retryAfter: response.headers.get('retry-after') ?? undefined,
        safeDetails: { batch: detail },
    });
}

/** Reads and validates a JSON object from a literal, `@file`, or standard input. */
async function resolveAgentCommandInput(
    definition: AgentCommandDefinition,
    inputSource: string | undefined,
    dependencies: CliCommandDependencies,
): Promise<AgentJsonObject | undefined> {
    if (inputSource === undefined) return definition.defaultInput;
    return readJsonObjectInput(dependencies.io, inputSource, agentJsonObjectSchema, describeCommandNextStep(definition));
}

/** Applies explicit page controls while rejecting ambiguous duplicate sources. */
function applyPaginationOptions(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
): AgentJsonObject | undefined {
    if (!definition.paginated) return input;
    if (options.page !== undefined && input?.page !== undefined) {
        throw new CliExit('Page cannot be provided through both --page and --input', 3, { code: 'CLI_PAGINATION_CONFLICT' });
    }
    if (options.limit !== undefined && input?.limit !== undefined) {
        throw new CliExit('Limit cannot be provided through both --limit and --input', 3, { code: 'CLI_PAGINATION_CONFLICT' });
    }
    if (options.format === 'jsonl' && (options.all || options.page !== undefined || input?.page !== undefined)) {
        throw new CliExit('JSONL streams all pages automatically and cannot be combined with --all or page input', 3, {
            code: 'CLI_JSONL_PAGINATION_CONFLICT',
        });
    }
    if (options.all && (options.page !== undefined || input?.page !== undefined)) {
        throw new CliExit('--all always starts at page 1 and cannot be combined with page input', 3, {
            code: 'CLI_PAGINATION_CONFLICT',
        });
    }
    const merged = { ...input };
    if (options.page !== undefined) merged.page = options.page;
    if (options.limit !== undefined) merged.limit = options.limit;
    return Object.keys(merged).length === 0 ? undefined : merged;
}

/** Converts JSON object fields into recursive standard bracket-notation query entries. */
function serializeAgentQueryInput(input: AgentJsonObject): string[] {
    const entries: string[] = [];
    for (const [key, value] of Object.entries(input)) {
        appendAgentQueryEntries(entries, key, value);
    }
    return entries;
}

/** Appends one primitive leaf while recursively expanding object and indexed array paths. */
function appendAgentQueryEntries(entries: string[], fieldPath: string, value: AgentJsonValue | undefined): void {
    if (value === null || value === undefined) {
        throw new CliExit(`Command query input field cannot be null or undefined: ${fieldPath}`, 3, {
            code: 'CLI_QUERY_NULL_UNSUPPORTED',
        });
    }
    const arrayResult = z.array(agentJsonValueSchema).safeParse(value);
    if (arrayResult.success) {
        for (const [index, nestedValue] of arrayResult.data.entries()) {
            appendAgentQueryEntries(entries, `${fieldPath}[${index}]`, nestedValue);
        }
        return;
    }
    const objectResult = agentJsonObjectSchema.safeParse(value);
    if (objectResult.success) {
        for (const [key, nestedValue] of Object.entries(objectResult.data)) {
            appendAgentQueryEntries(entries, `${fieldPath}[${key}]`, nestedValue);
        }
        return;
    }
    entries.push(`${fieldPath}=${agentQueryScalarSchema.parse(value)}`);
}

/** Inserts a positional identifier into its OpenAPI path placeholder. */
function resolveAgentCommandPath(definition: AgentCommandDefinition, pathId: string | undefined): string {
    const pathParameter = definition.pathParameters[0];
    if (pathParameter === undefined) return definition.path;
    if (pathId === undefined) throw new CliExit(`Missing path identifier: ${pathParameter.name}`, 3, { code: 'CLI_ARGUMENT_REQUIRED' });
    return definition.path.replace(`{${pathParameter.name}}`, encodeURIComponent(pathId));
}

/** Reads one numeric constraint (such as a limit's `maximum`) from a catalog property schema, if present. */
function getSchemaNumericConstraint(
    schema: AgentCommandDefinition['inputSchema'],
    property: string,
    constraint: string,
): number | undefined {
    const schemaObject = agentJsonObjectSchema.safeParse(schema);
    if (!schemaObject.success) return undefined;
    const properties = agentJsonObjectSchema.safeParse(schemaObject.data.properties);
    if (!properties.success) return undefined;
    const propertySchema = agentJsonObjectSchema.safeParse(properties.data[property]);
    if (!propertySchema.success) return undefined;
    const value = z.number().safeParse(propertySchema.data[constraint]);
    return value.success ? value.data : undefined;
}

/** Composes a pagination option's help from its catalog property schema: default, lower bound, and cap when present. */
function describePaginationOption(schema: AgentCommandDefinition['inputSchema'], property: string, baseLabel: string): string {
    const facts: string[] = [];
    const defaultValue = getSchemaNumericConstraint(schema, property, 'default');
    if (defaultValue !== undefined) facts.push(`default ${defaultValue}`);
    const minimum = getSchemaPropertyMinimum(schema, property);
    if (minimum !== undefined) facts.push(`minimum ${minimum}`);
    const maximum = getSchemaNumericConstraint(schema, property, 'maximum');
    if (maximum !== undefined) facts.push(`max ${maximum}`);
    return facts.length === 0 ? baseLabel : `${baseLabel} (${facts.join(', ')})`;
}

/** Resolves a property's inclusive integer lower bound from either `minimum` or `exclusiveMinimum`. */
function getSchemaPropertyMinimum(schema: AgentCommandDefinition['inputSchema'], property: string): number | undefined {
    const inclusive = getSchemaNumericConstraint(schema, property, 'minimum');
    if (inclusive !== undefined) return inclusive;
    const exclusive = getSchemaNumericConstraint(schema, property, 'exclusiveMinimum');
    return exclusive === undefined ? undefined : exclusive + 1;
}

/** Parses a positive integer Commander option without accepting partial numeric strings. */
function parsePositiveInteger(value: string): number {
    const result = positiveIntegerSchema.safeParse(value);
    if (!result.success) throw new InvalidArgumentError('value must be a positive integer');
    return result.data;
}
