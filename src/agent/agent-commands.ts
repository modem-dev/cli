import { isDeepStrictEqual } from 'node:util';
import { Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { MODEM_PRODUCTION_API_URL, resolveCliCredential, type RedactedCredential } from '../auth/cli-config.ts';
import { assertExpectedOrganizationId, resolveCredentialOrganization } from '../auth/organization-binding.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import { classifyApiResponse, sendApiRequest, type CliHttpResponse } from '../http/http-transport.ts';
import { applyApiIdempotencyKey } from '../http/idempotency-key.ts';
import {
    createAppliedMutationOutputFailure,
    executeIdempotentMutation,
    type IdempotentMutationRequest,
} from '../http/mutation-executor.ts';
import { applyJsonFormatAlias, parseCliOutputFormat, writeJsonPayload, writeSuccessfulCliResponse } from '../output/cli-output.ts';
import { assertCommandOutputWritable, writeBoundedCommandPayload } from '../output/command-output.ts';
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
    describeCommandNextStep,
    parseFieldList,
    agentJsonObjectSchema,
    agentJsonValueSchema,
    assertAgentResponseJsonWithinBudget,
    type AgentCommandOptions,
    type AgentJsonObject,
    type AgentJsonValue,
} from './agent-command-invocation.ts';
import {
    registerAgentCommandDescription,
    registerAgentCommandDiscovery,
    SERVER_AWARE_PLAN_OPERATION_IDS,
    supportsServerAwareMutationPlan,
} from './agent-discovery.ts';
import {
    assertAgentResponseFields,
    createBatchMutationSummary,
    createFailedBatchRetryInput,
    createHistoryTruncationAnnotation,
    getBatchMutationResultRequirement,
    prepareAgentResponseItems,
    prepareAgentResponseObject,
    supportsDashboardUrl,
    validateBatchMutationResultBinding,
} from './agent-response.ts';
import { assertAgentCommandInput, assertAgentCommandPathParameter } from './command-input-validation.ts';
import { findAgentCommandDefinition, loadAgentCommandDefinitions, type AgentCommandDefinition } from './openapi-command-catalog.ts';
import { registerTopicDashboardCommands, resolveTopicDashboardLocation } from './topic-dashboard-command.ts';

/** Maximum total response bytes retained while following every pagination page. */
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

interface TopicArchiveOptions extends AgentCommandOptions {
    readonly reason?: string;
}

interface TopicArchiveInput {
    archived: true;
    archivedReason?: string;
}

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

interface MutationPlanBeforeValue {
    readonly before: AgentJsonValue;
    readonly beforePresent: boolean;
}

interface MutationPlanRequest {
    readonly method: string;
    readonly url: string;
    idempotency_key?: string;
}

interface AgentDryRunRequest {
    readonly method: string;
    readonly url: string;
    readonly headers: { readonly [name: string]: string };
    body?: AgentJsonValue;
}

interface IndeterminateBatchResponseDetails {
    batch_item_outcome: 'indeterminate';
    binding_reason: string;
    requested_count?: number;
    returned_count?: number;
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

    const resourceCommands = new Map<string, Command>();
    for (const definition of loadAgentCommandDefinitions()) {
        if (definition.action === undefined) {
            registerAgentEndpointCommand(program, definition, dependencies);
            continue;
        }

        let resourceCommand = resourceCommands.get(definition.resource);
        if (resourceCommand === undefined) {
            resourceCommand = program.command(definition.resource).description(`Work with Modem ${definition.resource}`);
            resourceCommand.action(() => resourceCommand?.outputHelp());
            resourceCommands.set(definition.resource, resourceCommand);
        }
        registerAgentEndpointCommand(resourceCommand, definition, dependencies);
    }

    const topicsCommand = resourceCommands.get('topics');
    const topicUpdateDefinition = findAgentCommandDefinition('topics', 'update');
    if (topicsCommand !== undefined) {
        registerTopicDashboardCommands(topicsCommand, dependencies);
        if (topicUpdateDefinition !== undefined) {
            registerTopicArchiveCommands(topicsCommand, topicUpdateDefinition, dependencies);
        }
    }
}

/** Adds the output controls every generated command shares. */
function addSharedCommandOptions(command: Command, formatDescription: string): Command {
    return command
        .option('--format <format>', formatDescription, parseCliOutputFormat)
        .option('--json', 'alias for --format json')
        .option('--output-file <path>', 'write full output to a secure local file')
        .hook('preAction', applyJsonFormatAlias);
}

/** Adds the write-safety controls shared by generated mutations and the topic archive sugar. */
function addMutationOptions(command: Command): Command {
    return command
        .option('--idempotency-key <key>', 'explicit idempotency key')
        .option('--expected-org-id <id>', 'refuse execution when the active credential belongs to another organization')
        .option('--no-idempotency', 'disable automatic idempotency keys')
        .option('--dry-run', 'validate and print a redacted request plan without sending it')
        .option('--plan', 'fetch current state and plan a supported single-resource PATCH without sending it');
}

/** Registers one generated endpoint beneath either the root command or a resource command. */
function registerAgentEndpointCommand(
    parentCommand: Command,
    definition: AgentCommandDefinition,
    dependencies: CliCommandDependencies,
): void {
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
                ? 'JSON object literal, @file, or - for query input'
                : 'JSON object literal, @file, or - for request body';
        if (definition.inputRequired) command.requiredOption('--input <value>', `${inputDescription} (required)`);
        else command.option('--input <value>', inputDescription);
        command.option('--input-sha256 <digest>', 'require resolved input bytes to match SHA-256');
    }

    addSharedCommandOptions(command, 'json, pretty, or jsonl');

    if (definition.sideEffect === 'none') {
        command.option('--fields <fields>', 'comma-separated response fields to retain', (value) =>
            parseFieldList(value, 'response field name'),
        );
    }
    if (supportsDashboardUrl(definition)) {
        command
            .option('--include-url', 'add the production Modem dashboard URL to each topic')
            .option('--org <slug>', 'organization slug, or MODEM_ORG_SLUG');
    }
    if (definition.sideEffect === 'mutation') addMutationOptions(command);
    if (definition.paginated) {
        command
            .option('--page <number>', 'page number for one-page reads', parsePositiveInteger)
            .option('--limit <number>', 'page size, capped by the API at 100', parsePositiveInteger)
            .option('--all', 'fetch every page explicitly');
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
}

/** Registers archive and unarchive sugar backed by the canonical `topics update` operation. */
function registerTopicArchiveCommands(
    topicsCommand: Command,
    updateDefinition: AgentCommandDefinition,
    dependencies: CliCommandDependencies,
): void {
    const archiveCommand = addMutationOptions(
        addSharedCommandOptions(topicsCommand.command('archive').description('Archive a topic through topics update'), 'json or pretty'),
    )
        .argument('<topicId>', 'topicId path identifier')
        .option('--reason <reason>', 'optional archive reason')
        .action(async (topicId: string, options: TopicArchiveOptions) => {
            const input: TopicArchiveInput = { archived: true };
            if (options.reason !== undefined) input.archivedReason = options.reason;
            await executeAgentEndpointCommand(updateDefinition, topicId, { ...options, input: JSON.stringify(input) }, dependencies);
        });
    archiveCommand.addHelpText('after', '\nCanonical equivalent:\n  modem topics update <topicId> --input \'{"archived":true}\'\n');

    addMutationOptions(
        addSharedCommandOptions(
            topicsCommand.command('unarchive').description('Unarchive a topic through topics update'),
            'json or pretty',
        ),
    )
        .argument('<topicId>', 'topicId path identifier')
        .action(async (topicId: string, options: AgentCommandOptions) => {
            await executeAgentEndpointCommand(
                updateDefinition,
                topicId,
                { ...options, input: JSON.stringify({ archived: false }) },
                dependencies,
            );
        });
}

/** Executes one generated resource command through schema validation, shared transport, and bounded output. */
async function executeAgentEndpointCommand(
    definition: AgentCommandDefinition,
    pathId: string | undefined,
    options: AgentCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    if (options.plan && options.dryRun) {
        throw new CliExit('--plan and --dry-run cannot be combined', 3, {
            code: 'CLI_PLAN_DRY_RUN_CONFLICT',
        });
    }
    if (options.plan && !supportsServerAwareMutationPlan(definition)) {
        throw new CliExit(`Server-aware planning is unsupported for ${definition.command}`, 3, {
            code: 'CLI_PLAN_UNSUPPORTED',
            safeDetails: { supported_operations: SERVER_AWARE_PLAN_OPERATION_IDS },
            nextSteps: [describeCommandNextStep(definition)],
        });
    }
    if (options.format === 'jsonl' && !definition.paginated) {
        throw new CliExit('JSONL output is available only for paginated list commands', 3, {
            code: 'CLI_JSONL_REQUIRES_LIST',
        });
    }

    const resolvedInput = await resolveAgentCommandInput(options.input, options.inputSha256, dependencies);
    const input = applyPaginationOptions(definition, resolvedInput?.value, options);
    assertAgentCommandInput(definition, input);
    assertAgentCommandPathParameter(definition, pathId);
    assertAgentResponseFields(definition, options.fields);
    if (options.includeUrl) resolveTopicDashboardLocation(options, dependencies.io);
    const requestPath = resolveAgentCommandPath(definition, pathId);
    const recoveryInput =
        definition.sideEffect === 'mutation' && resolvedInput !== undefined
            ? await createRecoveryInputReference(dependencies.io, resolvedInput.originalSource, resolvedInput.rawText)
            : undefined;

    if (options.dryRun) {
        await writeAgentDryRun(definition, pathId, requestPath, input, options, recoveryInput, dependencies);
        return;
    }

    // Every output refusal this command can decide locally happens here, before any request is sent.
    // A dry run is exempt on purpose: it returns above without ever touching the output destination.
    await assertCommandOutputWritable(dependencies.io, options.outputFile);
    const credential = await resolveCliCredential(dependencies.io);
    let executionOptions = options;
    if (definition.sideEffect === 'mutation') {
        const identity = await resolveCredentialOrganization(dependencies.fetchImplementation, credential, [
            describeCommandNextStep(definition),
        ]);
        assertExpectedOrganizationId(options.expectedOrgId, identity.organization.id);
        executionOptions = { ...options, expectedOrgId: identity.organization.id };
    }
    if (executionOptions.plan) {
        await writeServerAwareMutationPlan(
            definition,
            pathId,
            requestPath,
            input,
            executionOptions,
            recoveryInput,
            credential,
            dependencies,
        );
        return;
    }
    if (definition.paginated && executionOptions.all) {
        await executeAllPages(definition, requestPath, input, executionOptions, credential, dependencies);
        return;
    }

    const { response, idempotencyKey } = await sendClassifiedAgentRequest(
        definition,
        pathId,
        requestPath,
        input,
        executionOptions,
        credential,
        dependencies,
        recoveryInput,
    );
    try {
        await writeAgentCommandResponse(definition, response, input, pathId, executionOptions, dependencies);
        if (recoveryInput !== undefined) {
            await removeRecoveryInputReference(dependencies.io, recoveryInput).catch(() => undefined);
        }
    } catch (error) {
        throw createPostResponseMutationFailure(
            error,
            definition,
            pathId,
            input,
            executionOptions,
            response,
            idempotencyKey,
            recoveryInput,
        );
    }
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
                  nextSteps: [describeCommandNextStep(definition)],
                  cause,
              });
    if (definition.sideEffect !== 'mutation' || failure.outputAlreadyWritten) return failure;

    const replayStep =
        idempotencyKey === undefined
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

/** Fetches current resource state and emits a requested-field diff without sending the planned PATCH. */
async function writeServerAwareMutationPlan(
    definition: AgentCommandDefinition,
    pathId: string | undefined,
    requestPath: string,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    recoveryInput: RecoveryInputReference | undefined,
    credential: RedactedCredential,
    dependencies: CliCommandDependencies,
): Promise<void> {
    if (pathId === undefined || input === undefined) {
        throw new CliExit(`Server-aware planning requires a resource identifier and update input: ${definition.command}`, 3, {
            code: 'CLI_PLAN_INPUT_REQUIRED',
        });
    }
    const getDefinition = findAgentCommandDefinition(definition.resource, 'get');
    if (getDefinition === undefined || getDefinition.method !== 'GET') {
        throw new CliExit(`Server-aware planning has no canonical read operation for ${definition.command}`, 1, {
            code: 'CLI_PLAN_READ_UNAVAILABLE',
            nextSteps: [describeCommandNextStep(definition)],
        });
    }
    const { response: currentResponse } = await sendClassifiedAgentRequest(
        getDefinition,
        pathId,
        resolveAgentCommandPath(getDefinition, pathId),
        undefined,
        { ...options, idempotency: undefined, idempotencyKey: undefined, plan: false },
        credential,
        dependencies,
    );
    assertAgentResponseJsonWithinBudget(getDecodedAgentResponseBody(currentResponse));
    const currentResult = agentJsonObjectSchema.safeParse(currentResponse.parsedBody);
    if (!currentResult.success) {
        throw new CliExit(`Server-aware planning received an invalid current resource for ${definition.command}`, 1, {
            code: 'CLI_PLAN_CURRENT_RESOURCE_INVALID',
            nextSteps: [describeCommandNextStep(getDefinition)],
        });
    }

    const mutationRequest = createAgentRequestPlan(definition, requestPath, input, options, credential.reveal());
    const idempotencyKey = mutationRequest.headers.get('Idempotency-Key') ?? undefined;
    const plannedRequest: MutationPlanRequest = {
        method: definition.method,
        url: mutationRequest.url.toString(),
    };
    if (idempotencyKey !== undefined) plannedRequest.idempotency_key = idempotencyKey;
    const diff = Object.fromEntries(
        Object.entries(input).map(([field, requested]) => {
            const { before, beforePresent } = resolveMutationPlanBeforeValue(definition, currentResult.data, field);
            return [field, { before, before_present: beforePresent, requested, changed: !isDeepStrictEqual(before, requested) }];
        }),
    );
    await writeBoundedCommandPayload(dependencies.io, {
        payload: {
            ok: true,
            plan: true,
            sent: false,
            operation_id: definition.operationId,
            resource_id: pathId,
            organization_id: options.expectedOrgId,
            tenant_binding: 'cli_whoami',
            concurrency_protection: 'unavailable',
            requested_changes: input,
            diff,
            request: plannedRequest,
            // The plan itself consumed `--output-file`, so replaying into that same path would refuse.
            next_steps: [
                {
                    action: 'execute_request',
                    argv: createAgentExecutionArgv(
                        definition,
                        pathId,
                        input,
                        { ...options, outputFile: undefined },
                        idempotencyKey,
                        recoveryInput,
                    ),
                },
            ],
        },
        response: currentResponse,
        format: options.format,
        outputFile: options.outputFile,
    });
}

/** Resolves update-field state from the canonical GET response, including topic archive state derived from archivedAt. */
function resolveMutationPlanBeforeValue(
    definition: AgentCommandDefinition,
    currentResource: AgentJsonObject,
    field: string,
): MutationPlanBeforeValue {
    if (definition.operationId === 'topics.update' && field === 'archived' && Object.hasOwn(currentResource, 'archivedAt')) {
        return { before: currentResource.archivedAt !== null, beforePresent: true };
    }
    const beforePresent = Object.hasOwn(currentResource, field);
    return { before: beforePresent ? (currentResource[field] ?? null) : null, beforePresent };
}

/** Fetches a complete offset-paginated collection with a no-progress guard. */
async function executeAllPages(
    definition: AgentCommandDefinition,
    requestPath: string,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    credential: RedactedCredential,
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

    while (true) {
        const { response } = await sendClassifiedAgentRequest(
            definition,
            undefined,
            requestPath,
            { ...(input ?? {}), page: nextPage },
            options,
            credential,
            dependencies,
        );
        assertAgentResponseJsonWithinBudget(getDecodedAgentResponseBody(response));
        aggregateResponseBytes = addAllPagesResponseBytes(aggregateResponseBytes, Buffer.byteLength(response.rawText));
        const envelope = parsePaginatedEnvelope(definition, response.parsedBody);
        const responseItems = prepareAgentResponseItems(definition, envelope.data, options, dependencies.io);
        finalResponse = response;
        totalCount = envelope.totalCount;
        finalLimit = envelope.limit;

        if (streamJsonLines) {
            for (const item of responseItems) writeJsonPayload(dependencies.io, item, 'jsonl');
            streamedCount += responseItems.length;
        } else {
            allItems.push(...responseItems);
        }

        // Count what was actually received, never what the envelope's page/limit implies: a short page
        // (the API computes totalCount and the rows in two unsynchronised queries) would otherwise make
        // the streaming path stop early and still report a complete collection.
        if ((streamJsonLines ? streamedCount : allItems.length) >= totalCount) break;
        // Both guards catch a server that keeps answering without ever moving past the page it is on.
        if (envelope.data.length === 0 || envelope.page + 1 <= nextPage) {
            throw new CliExit(`Pagination stopped making progress at page ${envelope.page}`, 1, {
                code: 'CLI_PAGINATION_NO_PROGRESS',
            });
        }
        nextPage = envelope.page + 1;
    }

    dependencies.io.writeStderr(`Fetched ${totalCount} items across ${nextPage} page${nextPage === 1 ? '' : 's'}\n`);
    if (streamJsonLines) {
        writeSuccessfulCliResponse(
            dependencies.io,
            { status: finalResponse.status, headers: finalResponse.headers, rawText: '', parsedBody: null },
            'json',
        );
        return;
    }

    const outputOptions = {
        payload: { data: allItems, totalCount, page: 1, limit: finalLimit },
        response: finalResponse,
        format: options.format,
        outputFile: options.outputFile,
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
            nextSteps: [describeCommandNextStep(definition)],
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
    credential: RedactedCredential,
    dependencies: CliCommandDependencies,
    recoveryInput?: RecoveryInputReference,
): Promise<AgentRequestOutcome> {
    const apiKey = credential.reveal();
    const request = createAgentRequestPlan(definition, requestPath, input, options, apiKey);
    const idempotencyKey = request.headers.get('Idempotency-Key') ?? undefined;
    const retryStep =
        definition.sideEffect === 'mutation' && idempotencyKey !== undefined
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
        fetchImplementation: dependencies.fetchImplementation,
        url: request.url,
        init: requestInit,
        secrets: [apiKey],
        failureNextSteps: [describeCommandNextStep(definition)],
    };
    if (idempotencyKey !== undefined) mutationRequest = { ...mutationRequest, idempotencyKey };
    if (retryStep !== undefined) mutationRequest = { ...mutationRequest, retryStep };
    const response =
        definition.sideEffect === 'mutation'
            ? await executeIdempotentMutation(mutationRequest)
            : classifyApiResponse(await sendApiRequest(dependencies.fetchImplementation, request.url, requestInit), {
                  secrets: [apiKey],
                  nextSteps: [describeCommandNextStep(definition)],
              });

    if (idempotencyKey === undefined) return { response };
    return { response, idempotencyKey };
}

/** Emits a no-network mutation request plan with a reusable idempotency key and executable argv. */
async function writeAgentDryRun(
    definition: AgentCommandDefinition,
    pathId: string | undefined,
    requestPath: string,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    recoveryInput: RecoveryInputReference | undefined,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const request = createAgentRequestPlan(definition, requestPath, input, options, undefined);
    const idempotencyKey = request.headers.get('Idempotency-Key') ?? undefined;
    const body = request.body === undefined ? undefined : agentJsonValueSchema.parse(JSON.parse(request.body));
    const requestDetails: AgentDryRunRequest = {
        method: definition.method,
        url: request.url.toString(),
        headers: Object.fromEntries([...request.headers.entries()].filter(([name]) => name.toLowerCase() !== 'authorization')),
    };
    if (body !== undefined) requestDetails.body = body;
    writeJsonPayload(
        dependencies.io,
        {
            ok: true,
            dry_run: true,
            sent: false,
            tenant_binding: 'unavailable',
            concurrency_protection: 'unavailable',
            request: requestDetails,
            validation: { schema: definition.operationId, valid: true },
            next_steps: [
                {
                    action: 'execute_request',
                    argv: createAgentExecutionArgv(definition, pathId, input, options, idempotencyKey, recoveryInput),
                },
            ],
        },
        options.format,
    );
}

/** Assembles query/body/headers identically for dry-run and real execution. */
function createAgentRequestPlan(
    definition: AgentCommandDefinition,
    requestPath: string,
    input: AgentJsonObject | undefined,
    options: AgentCommandOptions,
    apiKey: string | undefined,
): AgentRequestPlan {
    const queryEntries = definition.inputDestination === 'query' && input !== undefined ? serializeAgentQueryInput(input) : [];
    const url = resolveApiRequestUrl(new URL(MODEM_PRODUCTION_API_URL), requestPath, queryEntries);
    const headers = new Headers({ Accept: 'application/json' });
    if (apiKey !== undefined) headers.set('Authorization', `Bearer ${apiKey}`);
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
            nextSteps: [describeCommandNextStep(definition)],
        });
    }

    assertAgentResponseJsonWithinBudget(getDecodedAgentResponseBody(response));
    const responsePayloadResult = agentJsonValueSchema.safeParse(response.parsedBody);
    if (!responsePayloadResult.success) {
        throw new CliExit(`Response is invalid for ${definition.command}`, 1, {
            code: 'CLI_RESPONSE_INVALID',
            nextSteps: [describeCommandNextStep(definition)],
        });
    }

    if (definition.paginated) {
        const envelope = parsePaginatedEnvelope(definition, response.parsedBody);
        const responseItems = prepareAgentResponseItems(definition, envelope.data, options, dependencies.io);
        const outputOptions = {
            payload: options.fields === undefined && !options.includeUrl ? response.parsedBody : { ...envelope, data: responseItems },
            response,
            format: options.format,
            outputFile: options.outputFile,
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
    const hasBatchResults = responseRecordResult.success && Object.hasOwn(responseRecordResult.data, 'results');
    const batchResult = batchResultEnvelopeSchema.safeParse(responsePayloadResult.data);
    if (
        definition.sideEffect === 'mutation' &&
        (batchResultRequirement === 'required' || (batchResultRequirement === 'optional' && hasBatchResults))
    ) {
        if (!batchResult.success) throwIndeterminateBatchResponse(definition, 'result_envelope_invalid');
        const binding = validateBatchMutationResultBinding(definition, input, batchResult.data.results);
        if (binding.status === 'indeterminate') {
            throwIndeterminateBatchResponse(definition, binding.reason, binding.requested_count, binding.returned_count);
        }
        const failedIndexes = batchResult.data.results.flatMap((result, index) => (result.success ? [] : [index]));
        if (failedIndexes.length > 0) {
            await writeFailedBatchMutation(definition, response, batchResult.data, failedIndexes, input, pathId, options, dependencies);
            return;
        }
    }

    const historyAnnotation = createHistoryTruncationAnnotation(definition, responsePayloadResult.data, input, pathId, options);
    const preparedResponse = prepareAgentResponseObject(definition, responsePayloadResult.data, options, dependencies.io);
    let payload = preparedResponse;
    if (historyAnnotation !== undefined) {
        const preparedRecordResult = agentJsonObjectSchema.safeParse(preparedResponse);
        if (!preparedRecordResult.success) {
            throw new CliExit(`History response is invalid for ${definition.command}`, 1, {
                code: 'CLI_HISTORY_RESPONSE_INVALID',
                nextSteps: [describeCommandNextStep(definition)],
            });
        }
        payload = agentJsonObjectSchema.parse({ ...preparedRecordResult.data, ...historyAnnotation });
    }
    await writeBoundedCommandPayload(dependencies.io, {
        payload,
        response,
        format: options.format,
        outputFile: options.outputFile,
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
    reason: string,
    requestedCount?: number,
    returnedCount?: number,
): never {
    const safeDetails: IndeterminateBatchResponseDetails = {
        batch_item_outcome: 'indeterminate',
        binding_reason: reason,
    };
    if (requestedCount !== undefined) safeDetails.requested_count = requestedCount;
    if (returnedCount !== undefined) safeDetails.returned_count = returnedCount;
    throw new CliExit(`Batch mutation response cannot be bound to the original request for ${definition.command}`, 1, {
        code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
        safeDetails,
        nextSteps: [describeCommandNextStep(definition)],
    });
}

/**
 * Writes a per-item batch failure and then exits non-zero.
 *
 * The API answers HTTP 200 with failures inside the envelope, so the full results are written first
 * and the exit carries only the summary — a caller that ignores the exit code still sees every row.
 *
 * The recovery step has to travel inside that written payload: the exit sets `outputAlreadyWritten`,
 * which stops the failure writer from emitting a second document, so steps left only on the error are
 * never printed. When the payload lands in a file, the same step is repeated on the stdout receipt.
 */
async function writeFailedBatchMutation(
    definition: AgentCommandDefinition,
    response: CliHttpResponse,
    envelope: z.infer<typeof batchResultEnvelopeSchema>,
    failedIndexes: readonly number[],
    input: AgentJsonObject | undefined,
    pathId: string | undefined,
    options: AgentCommandOptions,
    dependencies: CliCommandDependencies,
): Promise<never> {
    const { results } = envelope;
    const batchSummary = createBatchMutationSummary(definition, results, failedIndexes, input);
    const retryInput = createFailedBatchRetryInput(definition, input, results, failedIndexes);
    const retryInputText = retryInput === undefined ? undefined : JSON.stringify(retryInput);
    const retryRecoveryInput =
        retryInputText === undefined ? undefined : await createRecoveryInputReference(dependencies.io, retryInputText, retryInputText);
    const nextSteps: CliNextStep[] =
        retryInput === undefined
            ? []
            : [
                  {
                      action: 'retry_failed_items',
                      argv: createAgentExecutionArgv(
                          definition,
                          pathId,
                          retryInput,
                          { ...options, outputFile: undefined },
                          undefined,
                          retryRecoveryInput,
                      ),
                  },
              ];
    const batchPayload =
        nextSteps.length === 0
            ? { ...envelope, batch_summary: batchSummary }
            : { ...envelope, batch_summary: batchSummary, next_steps: nextSteps };
    await writeBoundedCommandPayload(dependencies.io, {
        payload: batchPayload,
        response,
        format: options.format,
        outputFile: options.outputFile,
        nextSteps,
    });
    throw new CliExit(
        `Batch mutation completed with ${batchSummary.failure_count} failed item${batchSummary.failure_count === 1 ? '' : 's'}`,
        1,
        {
            code: 'CLI_BATCH_PARTIAL_FAILURE',
            safeDetails: { batch_summary: batchSummary },
            nextSteps,
            outputAlreadyWritten: true,
        },
    );
}

/** Reads and validates a digest-bound JSON object from a literal, `@file`, or standard input. */
async function resolveAgentCommandInput(
    inputSource: string | undefined,
    expectedSha256: string | undefined,
    dependencies: CliCommandDependencies,
): Promise<ResolvedAgentCommandInput | undefined> {
    if (inputSource === undefined) return undefined;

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
        throw new CliExit('Command input must be a valid JSON object', 3, { code: 'CLI_INPUT_JSON_INVALID' });
    }
    assertRecoveryInputSha256(rawText, expectedSha256, 'Command input');
    if (!result.success) throw new CliExit('Command input must be a JSON object', 3, { code: 'CLI_INPUT_OBJECT_REQUIRED' });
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

/** Parses a positive integer Commander option without accepting partial numeric strings. */
function parsePositiveInteger(value: string): number {
    const result = positiveIntegerSchema.safeParse(value);
    if (!result.success) throw new InvalidArgumentError('value must be a positive integer');
    return result.data;
}
