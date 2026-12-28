import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { resolveCliSession, type CliSession } from '../auth/cli-session.ts';
import { assertExpectedOrganizationId, resolveCredentialOrganization } from '../auth/organization-binding.ts';
import { registerIntegrationConnectCommand, renderIntegrationListPayload } from '../commands/integrations-command.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, replaceCliFailureNextStep, routeJsonlStreamFailure, type CliNextStep } from '../core/cli-errors.ts';
import { classifyApiResponse, sendApiRequest, type CliHttpResponse } from '../http/http-transport.ts';
import { applyApiIdempotencyKey, assertApiIdempotencyControls } from '../http/idempotency-key.ts';
import {
    createAppliedMutationOutputFailure,
    executeIdempotentMutation,
    type IdempotentMutationRequest,
} from '../http/mutation-executor.ts';
import { applyJsonFormatAlias, parseCliOutputFormat, writeJsonPayload, type CliSuccessMeta } from '../output/cli-output.ts';
import { assertCommandOutputWritable, prepareBoundedCliFailure, writeBoundedCommandPayload } from '../output/command-output.ts';
import { addJqOutputOption } from '../output/jq-output.ts';
import {
    assertRecoveryArtifactFresh,
    assertRecoveryInputSha256,
    createRecoveryInputReference,
    removeRecoveryInputReference,
    type RecoveryInputReference,
} from '../request/recovery-input.ts';
import { resolveApiRequestUrl } from '../request/request-url.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import { summarizeOpaqueBody } from '../safety/secret-redaction.ts';
import {
    createAgentExecutionArgv,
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
    createBatchMutationSummary,
    createHistoryTruncationAnnotation,
    createIndeterminateBatchSummary,
    getBatchMutationResultRequirement,
    hasCountOnlyBatchProof,
    prepareAgentResponseItems,
    prepareAgentResponseObject,
    proveCountOnlyBatchOutcome,
    supportsDashboardUrl,
    validateBatchMutationResultBinding,
    type BatchMutationSummary,
} from './agent-response.ts';
import { assertAgentCommandInput, assertAgentCommandPathParameter } from './command-input-validation.ts';
import {
    findTopicArchiveShortcutDefinition,
    isAgentCatalogAvailable,
    loadAgentCommandDefinitions,
    TOPIC_ARCHIVE_OPERATION_ID,
    type AgentCommandDefinition,
} from './openapi-command-catalog.ts';
import { registerTopicDashboardCommands, resolveTopicDashboardLocation } from './topic-dashboard-command.ts';

/** Maximum total response bytes retained while following every pagination page. */
/** The list operation whose rows `integrations connect` and onboarding act on. */
const INTEGRATIONS_LIST_OPERATION_ID = 'integrations.list';
export const MAX_ALL_PAGES_RESPONSE_BYTES = 64 * 1024 * 1024;

const positiveIntegerSchema = z.coerce.number().int().positive();
const paginatedEnvelopeSchema = z
    .object({
        data: z.array(agentJsonValueSchema),
        totalCount: z.number().int().nonnegative(),
        page: z.number().int().positive(),
        limit: z.number().int().positive(),
    })
    .catchall(agentJsonValueSchema);
const batchResultEnvelopeSchema = z
    .object({
        results: z.array(z.object({ success: z.boolean() }).catchall(agentJsonValueSchema)),
    })
    .catchall(agentJsonValueSchema);
/** A finite number, the only batch-response aggregate safe to echo back as a reported count. */
const safeReportedCountSchema = z.number().finite();

interface TopicArchiveOptions extends AgentCommandOptions {
    readonly reason?: string;
}

interface TopicArchiveInput {
    archived: true;
    archivedReason?: string;
}

const topicArchiveReasonOptionSchema = z.string().optional();

interface ResolvedAgentCommandInput {
    readonly value: AgentJsonObject;
    readonly rawText: string;
    readonly originalSource: string;
}

interface AgentRequestPlan {
    readonly url: URL;
    readonly headers: Headers;
    readonly body?: string;
}

/** The `error.details.batch` block shared by partial and indeterminate batch failures. */
interface BatchFailureDetail {
    readonly summary: BatchMutationSummary;
    readonly binding_reason?: string;
    readonly results?: readonly AgentJsonValue[];
    readonly reported?: AgentJsonObject;
}

/** One completed request plus the key that makes replaying it safe. */
interface AgentRequestOutcome {
    readonly response: CliHttpResponse;
    readonly idempotencyKey?: string;
}

/** Registers generated agent-first resource commands plus unauthenticated discovery and schema inspection. */
export function registerAgentCommands(program: Command, dependencies: CliCommandDependencies): void {
    registerAgentCommandDiscovery(program, dependencies);
    registerAgentCommandDescription(program, dependencies);

    // Without a resolved catalog there is no generated command to register. Hand-written commands
    // (auth, skill, api, version, help) stay usable; generated-resource invocations surface the catalog
    // failure through command routing, and discovery commands raise it when they load definitions.
    // `topics url` is the exception worth keeping: it derives a dashboard link locally from arguments
    // alone, so the skill promises it works offline, and dropping it with the catalog would break that
    // promise exactly when the network the catalog needs is the thing that is missing.
    // `integrations connect` is kept for the same reason: it is hand-written over the list endpoint, so it
    // does not need the catalog to know how to call it.
    if (!isAgentCatalogAvailable()) {
        registerTopicDashboardCommands(createResourceCommand(program, 'topics'), dependencies);
        registerIntegrationConnectCommand(createResourceCommand(program, 'integrations'), dependencies);
        return;
    }

    const resourceCommands = new Map<string, Command>();
    for (const definition of loadAgentCommandDefinitions()) {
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

    registerIntegrationConnectCommand(resourceCommands.get('integrations') ?? createResourceCommand(program, 'integrations'), dependencies);

    const topicsCommand = resourceCommands.get('topics');
    const topicArchiveShortcutDefinition = findTopicArchiveShortcutDefinition();
    if (topicsCommand !== undefined) {
        registerTopicDashboardCommands(topicsCommand, dependencies);
        if (topicArchiveShortcutDefinition !== undefined) {
            registerTopicArchiveShortcuts(topicsCommand, topicArchiveShortcutDefinition, dependencies);
        }
    }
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
            .option('--output-file <path>', 'write full successful command output to a secure file; do not commit blindly')
            .hook('preAction', applyJsonFormatAlias),
    );
}

/** Adds the write-safety controls shared by generated mutations and the topic archive sugar. */
function addMutationOptions(command: Command): Command {
    return command
        .option('--idempotency-key <key>', 'explicit idempotency key')
        .option('--expected-org-id <id>', 'refuse execution when the active credential belongs to another organization')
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
    if (definition.pathParameters.length > 1) {
        throw new CliExit(`CLI command has unsupported multiple path parameters: ${definition.command}`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }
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
        command.option('--input-sha256 <digest>', 'require resolved input bytes to match SHA-256');
    }

    addSharedCommandOptions(command, definition.paginated ? 'json, pretty, or jsonl (streams all pages)' : 'json or pretty');

    if (supportsDashboardUrl(definition)) {
        command
            .option('--include-url', 'add the production Modem dashboard URL to each topic')
            .option('--org <slug>', 'organization slug, or MODEM_ORG_SLUG');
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
 *
 * `topics archive <topicId> --reason <reason>` predates the dedicated archive operation, when the command
 * was hand-written over `topics update`. The generated command that replaced it keeps the same spelling:
 * the shorthand is rewritten into the `--input` the operation takes before the command runs.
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
            actionCommand.setOptionValue('input', JSON.stringify(createTopicArchiveInput(reason)));
        });
}

/** Builds the archive request body both topic archive spellings send. */
function createTopicArchiveInput(reason: string | undefined): TopicArchiveInput {
    const input: TopicArchiveInput = { archived: true };
    if (reason !== undefined) input.archivedReason = reason;
    return input;
}

/**
 * Registers the hand-written topic archive shortcuts over the operation that carries archive state.
 *
 * With the dedicated archive operation in the catalog, `topics archive` is already its generated command,
 * so only `topics unarchive` is added here: the same operation with `archived: false`. A catalog from
 * before that operation existed has neither, and both are registered over `topics update` instead.
 */
function registerTopicArchiveShortcuts(
    topicsCommand: Command,
    shortcutDefinition: AgentCommandDefinition,
    dependencies: CliCommandDependencies,
): void {
    const canonicalCommand = `modem ${shortcutDefinition.command} <topicId> --input`;
    if (shortcutDefinition.operationId !== TOPIC_ARCHIVE_OPERATION_ID) {
        addMutationOptions(
            addSharedCommandOptions(
                topicsCommand.command('archive').description(`Archive a topic through ${shortcutDefinition.command}`),
                'json or pretty',
            ),
        )
            .argument('<topicId>', 'topicId path identifier')
            .option('--reason <reason>', 'optional archive reason')
            .action(async (topicId: string, options: TopicArchiveOptions) => {
                const input = JSON.stringify(createTopicArchiveInput(options.reason));
                await executeAgentEndpointCommand(shortcutDefinition, topicId, { ...options, input }, dependencies);
            })
            .addHelpText('after', `\nCanonical equivalent:\n  ${canonicalCommand} '{"archived":true}'\n`);
    }

    addMutationOptions(
        addSharedCommandOptions(
            topicsCommand.command('unarchive').description(`Unarchive a topic through ${shortcutDefinition.command}`),
            'json or pretty',
        ),
    )
        .argument('<topicId>', 'topicId path identifier')
        .action(async (topicId: string, options: AgentCommandOptions) => {
            const input = JSON.stringify({ archived: false });
            await executeAgentEndpointCommand(shortcutDefinition, topicId, { ...options, input }, dependencies);
        })
        .addHelpText('after', `\nCanonical equivalent:\n  ${canonicalCommand} '{"archived":false}'\n`);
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
            code: 'CLI_JSONL_REQUIRES_LIST',
        });
    }

    const resolvedInput = await resolveAgentCommandInput(definition, options.input, options.inputSha256, dependencies);
    const input = applyPaginationOptions(definition, resolvedInput?.value, options);
    assertAgentCommandInput(definition, input);
    assertAgentCommandPathParameter(definition, pathId);
    if (options.includeUrl) resolveTopicDashboardLocation(options, dependencies.io);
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
    let executionOptions = options;
    if (definition.sideEffect === 'mutation') {
        const identity = await resolveCredentialOrganization(session);
        assertExpectedOrganizationId(options.expectedOrgId, identity.organization.id);
        executionOptions = { ...options, expectedOrgId: identity.organization.id };
    }
    const recoveryInput =
        definition.sideEffect === 'mutation' && resolvedInput !== undefined
            ? await createRecoveryInputReference(dependencies.io, resolvedInput.originalSource, resolvedInput.rawText)
            : undefined;
    if (definition.paginated && (executionOptions.all || executionOptions.format === 'jsonl')) {
        await executeAllPages(definition, requestPath, input, executionOptions, session, dependencies);
        return;
    }

    let outcome: AgentRequestOutcome;
    try {
        outcome = await sendClassifiedAgentRequest(
            definition,
            pathId,
            requestPath,
            input,
            executionOptions,
            session,
            dependencies,
            recoveryInput,
        );
    } catch (failure) {
        if (recoveryInput !== undefined && !(failure instanceof CliExit && cliFailureReferencesRecoveryInput(failure, recoveryInput))) {
            await removeRecoveryInputReference(dependencies.io, recoveryInput).catch(() => undefined);
        }
        throw failure;
    }
    const { response, idempotencyKey } = outcome;
    try {
        await writeAgentCommandResponse(definition, response, input, pathId, executionOptions, dependencies);
        if (recoveryInput !== undefined) {
            await removeRecoveryInputReference(dependencies.io, recoveryInput).catch(() => undefined);
        }
    } catch (error) {
        let failure = createPostResponseMutationFailure(
            error,
            definition,
            pathId,
            input,
            executionOptions,
            response,
            idempotencyKey,
            recoveryInput,
        );
        if (definition.sideEffect === 'mutation' && failure instanceof CliExit) {
            const preparedFailure = await prepareBoundedCliFailure(dependencies.io, failure, executionOptions.format);
            failure =
                preparedFailure.outputExternalizationOutcome === 'failed'
                    ? createPostResponseMutationFailure(
                          preparedFailure,
                          definition,
                          pathId,
                          input,
                          executionOptions,
                          response,
                          idempotencyKey,
                          recoveryInput,
                      )
                    : preparedFailure;
        }
        if (recoveryInput !== undefined && !cliFailureReferencesRecoveryInput(failure, recoveryInput)) {
            await removeRecoveryInputReference(dependencies.io, recoveryInput).catch(() => undefined);
        }
        throw failure;
    }
}

/** Keeps a private recovery artifact only when the emitted command refers to that exact artifact. */
function cliFailureReferencesRecoveryInput(failure: CliExit, recoveryInput: RecoveryInputReference): boolean {
    return failure.nextStep?.argv.includes(recoveryInput.argument) === true;
}

/**
 * Preserves a completed mutation when any response processing or output step fails afterward.
 *
 * The server already applied the change, so the caller needs the outcome and the key it was sent with;
 * a recovery step that minted a fresh key would apply the same change a second time. Replay is offered
 * only when a key exists, and omits the original output destination so a local write failure cannot recur.
 */
function createPostResponseMutationFailure(
    cause: unknown,
    definition: AgentCommandDefinition,
    pathId: string | undefined,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    response: CliHttpResponse,
    idempotencyKey: string | undefined,
    recoveryInput: RecoveryInputReference | undefined,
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

    const replayStep: CliNextStep | undefined =
        idempotencyKey === undefined || failure.code === 'CLI_BATCH_RESPONSE_INDETERMINATE'
            ? undefined
            : {
                  action: 'replay_request',
                  argv: createAgentExecutionArgv(
                      definition,
                      pathId,
                      input,
                      { ...options, outputFile: undefined },
                      idempotencyKey,
                      recoveryInput,
                  ),
              };
    return createAppliedMutationOutputFailure(failure, response, idempotencyKey, replayStep);
}

/** Fetches a complete offset-paginated collection with a no-progress guard. */
async function executeAllPages(
    definition: AgentCommandDefinition,
    requestPath: string,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    session: CliSession,
    dependencies: CliCommandDependencies,
): Promise<void> {
    let nextPage = 1;
    let totalCount = 0;
    let finalLimit = options.limit ?? 0;
    let streamedCount = 0;
    let aggregateResponseBytes = 0;
    let finalResponse: CliHttpResponse;
    const allItems: AgentJsonValue[] = [];
    const streamJsonLines = options.format === 'jsonl' && options.outputFile === undefined;

    try {
        while (true) {
            const { response } = await sendClassifiedAgentRequest(
                definition,
                undefined,
                requestPath,
                { ...(input ?? {}), page: nextPage },
                options,
                session,
                dependencies,
            );
            assertAgentResponseJsonWithinBudget(getDecodedAgentResponseBody(response));
            aggregateResponseBytes = addAllPagesResponseBytes(aggregateResponseBytes, Buffer.byteLength(response.rawText));
            const envelope = parsePaginatedEnvelope(definition, response.parsedBody);
            const responseItems = prepareAgentResponseItems(definition, envelope.data, options, dependencies.io);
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
    } catch (cause) {
        if (!streamJsonLines || (streamedCount === 0 && nextPage === 1)) throw cause;
        const failure =
            cause instanceof CliExit ? cause : new CliExit('Unexpected JSONL stream failure', 1, { code: 'CLI_UNEXPECTED_FAILURE', cause });
        throw routeJsonlStreamFailure(failure);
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
    };
    await writeBoundedCommandPayload(
        dependencies.io,
        options.format === 'jsonl' ? { ...outputOptions, jsonLines: allItems } : outputOptions,
    );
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

/** Sends one authenticated request assembled from a generated command descriptor, returning its replay key. */
async function sendClassifiedAgentRequest(
    definition: AgentCommandDefinition,
    pathId: string | undefined,
    requestPath: string,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    session: CliSession,
    dependencies: CliCommandDependencies,
    recoveryInput?: RecoveryInputReference,
): Promise<AgentRequestOutcome> {
    const request = createAgentRequestPlan(definition, requestPath, input, options, session.apiUrl);
    const idempotencyKey = request.headers.get('Idempotency-Key') ?? undefined;
    const canRetryRead =
        definition.sideEffect === 'none' &&
        options.input === undefined &&
        !options.all &&
        options.format !== 'jsonl' &&
        options.jq === undefined;
    const canRetryMutation = definition.sideEffect === 'mutation' && idempotencyKey !== undefined;
    const retryStep: CliNextStep | undefined =
        canRetryRead || canRetryMutation
            ? {
                  action: 'retry_request',
                  argv: createAgentExecutionArgv(definition, pathId, input, options, idempotencyKey, recoveryInput),
              }
            : undefined;
    const requestInit: RequestInit = {
        method: definition.method,
        headers: request.headers,
    };
    if (request.body !== undefined) requestInit.body = request.body;
    let mutationRequest: IdempotentMutationRequest = {
        fetchImplementation: session.fetch,
        url: request.url,
        init: requestInit,
        secrets: session.secrets,
    };
    if (idempotencyKey !== undefined) mutationRequest = { ...mutationRequest, idempotencyKey };
    if (retryStep !== undefined) mutationRequest = { ...mutationRequest, retryStep };
    const response =
        definition.sideEffect === 'mutation'
            ? await executeIdempotentMutation(mutationRequest)
            : await sendClassifiedAgentReadRequest(session, request, requestInit, retryStep);

    if (idempotencyKey === undefined) return { response };
    return { response, idempotencyKey };
}

/** Sends a generated read and attaches retry only when its exact argv contains no caller-supplied input. */
async function sendClassifiedAgentReadRequest(
    session: CliSession,
    request: AgentRequestPlan,
    requestInit: RequestInit,
    retryStep: CliNextStep | undefined,
): Promise<CliHttpResponse> {
    let response: CliHttpResponse;
    try {
        response = await sendApiRequest(session.fetch, request.url, requestInit, {
            retryableTransportFailure: true,
        });
    } catch (cause) {
        if (!(cause instanceof CliExit) || cause.retryable !== true || retryStep === undefined) throw cause;
        throw replaceCliFailureNextStep(cause, retryStep);
    }
    return classifyApiResponse(response, { secrets: session.secrets, retryNextStep: retryStep });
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
    await writeBoundedCommandPayload(dependencies.io, {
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

/** Writes one response through JSONL list semantics and the bounded output budget. */
async function writeAgentCommandResponse(
    definition: AgentCommandDefinition,
    response: CliHttpResponse,
    input: AgentJsonObject | undefined,
    pathId: string | undefined,
    options: AgentCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    if (response.parsedBody === undefined) {
        throw new CliExit(`Response is invalid for ${definition.command}`, 1, {
            code: 'CLI_RESPONSE_INVALID',
            safeDetails: summarizeOpaqueBody(response.headers, response.rawText),
        });
    }

    assertAgentResponseJsonWithinBudget(getDecodedAgentResponseBody(response));
    const responsePayloadResult = agentJsonValueSchema.safeParse(response.parsedBody);
    if (!responsePayloadResult.success) {
        throw new CliExit(`Response is invalid for ${definition.command}`, 1, {
            code: 'CLI_RESPONSE_INVALID',
        });
    }

    if (definition.paginated) {
        const envelope = parsePaginatedEnvelope(definition, response.parsedBody);
        const responseItems = prepareAgentResponseItems(definition, envelope.data, options, dependencies.io);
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
            renderText: definition.operationId === INTEGRATIONS_LIST_OPERATION_ID ? renderIntegrationListPayload : undefined,
            itemCount: responseItems.length,
            pagination: {
                totalCount: envelope.totalCount,
                page: envelope.page,
                limit: envelope.limit,
                pagesFetched: 1,
                complete: (envelope.page - 1) * envelope.limit + responseItems.length >= envelope.totalCount,
            },
        };
        await writeBoundedCommandPayload(
            dependencies.io,
            options.format === 'jsonl' ? { ...outputOptions, jsonLines: responseItems } : outputOptions,
        );
        return;
    }

    const batchResultRequirement = getBatchMutationResultRequirement(definition);
    const responseRecordResult = agentJsonObjectSchema.safeParse(responsePayloadResult.data);
    const responseRecord = responseRecordResult.success ? responseRecordResult.data : undefined;
    const hasBatchResults = responseRecord !== undefined && Object.hasOwn(responseRecord, 'results');
    const batchResult = batchResultEnvelopeSchema.safeParse(responsePayloadResult.data);
    let batchSummary: BatchMutationSummary | undefined;
    // Every recognized batch mutation must resolve to a proven outcome. Row results are the strongest proof
    // and are mandatory wherever the contract declares them; otherwise the documented count is the only proof,
    // and a response that proves nothing is reported indeterminate rather than assumed complete.
    if (
        definition.sideEffect === 'mutation' &&
        (batchResultRequirement === 'required' || (batchResultRequirement === 'optional' && hasBatchResults))
    ) {
        if (!batchResult.success) {
            // A present-but-malformed results envelope is a server contract violation, distinct from an
            // absent one where the server reported only aggregate counts.
            const reason = hasBatchResults ? 'result_envelope_invalid' : 'result_envelope_absent';
            throwIndeterminateBatchResponse(definition, input, reason, undefined, undefined, responseRecord);
        }
        const binding = validateBatchMutationResultBinding(definition, input, batchResult.data.results);
        if (binding.status === 'indeterminate') {
            throwIndeterminateBatchResponse(
                definition,
                input,
                binding.reason,
                binding.requested_count,
                binding.returned_count,
                batchResult.data,
            );
        }
        const failedIndexes = batchResult.data.results.flatMap((result, index) => (result.success ? [] : [index]));
        if (failedIndexes.length > 0) {
            throwBatchPartialFailure(definition, response, batchResult.data, failedIndexes, input);
        }
        // Every recognized successful batch carries a complete batch_summary in meta.
        batchSummary = createBatchMutationSummary(definition, batchResult.data.results, [], input);
    } else if (definition.sideEffect === 'mutation' && hasCountOnlyBatchProof(definition)) {
        const proof = proveCountOnlyBatchOutcome(definition, input, responseRecord);
        if (proof.status === 'indeterminate') {
            throwIndeterminateBatchResponse(definition, input, proof.reason, proof.requested_count, undefined, responseRecord);
        }
        batchSummary = proof.summary;
    }

    const historyAnnotation = createHistoryTruncationAnnotation(definition, responsePayloadResult.data);
    const preparedResponse = prepareAgentResponseObject(definition, responsePayloadResult.data, options, dependencies.io);
    const responseMeta: CliSuccessMeta = { operation_id: definition.operationId };
    if (batchSummary !== undefined) responseMeta.batch_summary = batchSummary;
    if (historyAnnotation !== undefined) responseMeta.history = historyAnnotation;
    await writeBoundedCommandPayload(dependencies.io, {
        payload: preparedResponse,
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

/** Stops subset recovery when returned batch rows cannot be proven to match the original request. */
function throwIndeterminateBatchResponse(
    definition: AgentCommandDefinition,
    input: AgentJsonObject | undefined,
    reason: string,
    requestedCount?: number,
    returnedCount?: number,
    reportedSource?: AgentJsonObject,
): never {
    const summary = createIndeterminateBatchSummary(definition, input, requestedCount, returnedCount);
    const reported = reportedSource === undefined ? undefined : collectSafeReportedCounts(reportedSource);
    const batch: BatchFailureDetail =
        reported === undefined ? { summary, binding_reason: reason } : { summary, binding_reason: reason, reported };
    throw new CliExit(`Batch mutation response cannot be bound to the original request for ${definition.command}`, 1, {
        code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
        safeDetails: { batch },
    });
}

/** Copies a batch response's safe top-level numeric aggregates (such as mergedCount) into a reported block. */
function collectSafeReportedCounts(record: AgentJsonObject): AgentJsonObject | undefined {
    const counts = Object.entries(record).filter(([key, value]) => key !== 'results' && safeReportedCountSchema.safeParse(value).success);
    return counts.length === 0 ? undefined : Object.fromEntries(counts);
}

/** Converts HTTP-200 per-item failures into one standard failure envelope. */
function throwBatchPartialFailure(
    definition: AgentCommandDefinition,
    response: CliHttpResponse,
    envelope: z.infer<typeof batchResultEnvelopeSchema>,
    failedIndexes: readonly number[],
    input: AgentJsonObject | undefined,
): never {
    const summary = createBatchMutationSummary(definition, envelope.results, failedIndexes, input);
    const failureCount = summary.confirmed_failure_count;
    const message = `Batch mutation completed with ${failureCount} failed item${failureCount === 1 ? '' : 's'}`;
    const reported = collectSafeReportedCounts(envelope);
    const batch: BatchFailureDetail =
        reported === undefined ? { summary, results: envelope.results } : { summary, results: envelope.results, reported };
    const transportDetails = {
        code: 'CLI_BATCH_PARTIAL_FAILURE',
        status: response.status,
        requestId: response.headers.get('request-id') ?? response.headers.get('x-request-id') ?? undefined,
        retryAfter: response.headers.get('retry-after') ?? undefined,
    };
    throw new CliExit(message, 1, {
        ...transportDetails,
        safeDetails: { batch },
    });
}

/** Reads and validates a digest-bound JSON object from a literal, `@file`, or standard input. */
async function resolveAgentCommandInput(
    definition: AgentCommandDefinition,
    inputSource: string | undefined,
    expectedSha256: string | undefined,
    dependencies: CliCommandDependencies,
): Promise<ResolvedAgentCommandInput | undefined> {
    if (inputSource === undefined) {
        if (expectedSha256 !== undefined) {
            throw new CliExit('--input-sha256 requires --input', 3, { code: 'CLI_INPUT_REQUIRED' });
        }
        if (definition.defaultInput === undefined) return undefined;
        const defaultText = JSON.stringify(definition.defaultInput);
        return { value: definition.defaultInput, rawText: defaultText, originalSource: defaultText };
    }

    let rawText: string;
    if (inputSource === '-') {
        rawText = await dependencies.io.readStdin({ maxBytes: MAX_REQUEST_INPUT_BYTES });
    } else if (inputSource.startsWith('@')) {
        const filePath = inputSource.slice(1);
        if (!filePath) throw new CliExit('Command input file path cannot be empty', 3, { code: 'CLI_INPUT_FILE_PATH_EMPTY' });
        await assertRecoveryArtifactFresh(dependencies.io, filePath);
        try {
            rawText = await dependencies.io.readFile(filePath, { maxBytes: MAX_REQUEST_INPUT_BYTES });
        } catch (cause) {
            if (cause instanceof CliExit) throw cause;
            throw new CliExit(`Command input file could not be read: ${filePath}`, 3, {
                code: 'CLI_INPUT_FILE_UNREADABLE',
            });
        }
    } else {
        rawText = inputSource;
    }

    let result: ReturnType<typeof agentJsonObjectSchema.safeParse>;
    try {
        result = agentJsonObjectSchema.safeParse(JSON.parse(rawText));
    } catch {
        // Malformed JSON gets the exact describe recovery so the caller can re-read the input shape.
        throw new CliExit('Command input must be a valid JSON object', 3, {
            code: 'CLI_INPUT_JSON_INVALID',
            nextStep: describeCommandNextStep(definition),
        });
    }
    assertRecoveryInputSha256(rawText, expectedSha256, 'Command input');
    if (!result.success) {
        throw new CliExit('Command input must be a JSON object', 3, {
            code: 'CLI_INPUT_OBJECT_REQUIRED',
            nextStep: describeCommandNextStep(definition),
        });
    }
    return { value: result.data, rawText, originalSource: inputSource };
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
    const merged = { ...(input ?? {}) };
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
    entries.push(`${fieldPath}=${String(value)}`);
}

/** Inserts a positional identifier into its OpenAPI path placeholder. */
function resolveAgentCommandPath(definition: AgentCommandDefinition, pathId: string | undefined): string {
    const pathParameter = definition.pathParameters[0];
    if (pathParameter === undefined) return definition.path;
    if (pathId === undefined) throw new CliExit(`Missing path identifier: ${pathParameter.name}`, 3, { code: 'CLI_PATH_ID_REQUIRED' });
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
