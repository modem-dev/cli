import { randomUUID } from 'node:crypto';
import type { Command } from 'commander';
import { z } from 'zod';
import { createArgvPinner, pinProfileInProse } from '../auth/profile-argv.ts';
import { getActiveProfile } from '../auth/profile-context.ts';
import { SYSTEM_CLI_CLOCK } from '../core/cli-clock.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import { isRetryablePollFailure, pollRetryDelayMs, requestedRetryDelayMs } from '../core/poll-backoff.ts';
import {
    AGENT_INVOKE_TOOL,
    cancelAgentRun,
    readAgentRun,
    startAgentRun,
    type AgentRunHandle,
    type AgentRunState,
} from '../mcp/agent-run.ts';
import { McpDeadlineReached, type McpClient } from '../mcp/mcp-client.ts';
import { withModemMcp } from '../mcp/mcp-session.ts';
import { cliProtocolValueSchema, type CliProtocolObject, type CliProtocolValue } from '../output/cli-output.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { renderArgv } from '../output/text-render.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { parseTimeoutSeconds } from './auth-command.ts';

/** How long `modem ask` waits for an answer unless told otherwise. */
const DEFAULT_ASK_TIMEOUT_SECONDS = 600;
/** Floor between polls when the server answers "working" without holding the request open. */
const MINIMUM_POLL_SPACING_MS = 1_000;
const MAX_PROMPT_LENGTH = 100_000;

interface AskOptions extends CommandOutputOptions {
    readonly conversation?: string;
    readonly run?: string;
    readonly cancel?: boolean;
    readonly wait: boolean;
    readonly timeout: number;
    readonly idempotencyKey?: string;
}

/** What `modem ask` reports about a run. */
interface AskPayload {
    readonly status: string;
    readonly conversation_id: string;
    readonly run_id: string;
    /** The agent's answer, once the run completed. */
    readonly text?: string;
    /** Continues waiting for this run. */
    readonly resume_argv?: readonly string[];
    /** How to ask a follow-up in the same conversation: prose, because only the caller has the question. */
    readonly follow_up_hint?: string;
}

/** What one invocation has set in motion on the server so far, so a failure at any point can say how to go on. */
interface AskProgress {
    /** The key the start call was sent with; set just before it is sent. */
    idempotencyKey?: string;
    /** The run, once its ids are known. */
    handle?: AgentRunHandle;
}

/** How a run ended, reported as this command's failure. Waiting for it again would only report the same. */
const RUN_ENDED_CODES: ReadonlySet<string> = new Set(['CLI_AGENT_RUN_FAILED', 'CLI_AGENT_RUN_CANCELLED']);
const unknownOutcomeSchema = z.object({ request_outcome: z.literal('unknown') });
const failureDetailsSchema = z.record(z.string(), cliProtocolValueSchema);

/** Registers `modem ask`: one question to the Modem agent, from invoke to answer. */
export function registerAskCommand(program: Command, dependencies: CliCommandDependencies): void {
    addCommandOutputOptions(
        program
            .command('ask')
            .description('Ask the Modem agent a question about your organization and wait for its answer')
            .argument('[question]', 'the question, as you would ask it in the dashboard; - reads it from stdin')
            .option('--conversation <id>', 'continue this conversation: a follow-up question, or with --run the run to resume')
            .option('--run <id>', 'resume waiting for this run instead of starting one (needs --conversation)')
            .option('--cancel', 'cancel the run named by --conversation and --run')
            .option('--no-wait', 'start the run and return its ids immediately')
            .option('--timeout <seconds>', 'how long to wait for the answer', parseTimeoutSeconds, DEFAULT_ASK_TIMEOUT_SECONDS)
            .option('--idempotency-key <key>', 'reuse a key to retry a start that may have reached the server')
            .addHelpText(
                'after',
                `
A run spends agent credits and keeps going on the server whatever this command does.
Progress goes to stderr; the answer is the result. Ctrl-C or a timeout stops the waiting only:
the command exits 6 with the resume command, and --cancel stops the run itself.

  modem ask "Which customers asked about SSO this month?"
  modem ask "And which of those are on the enterprise plan?" --conversation <id>
  modem ask --conversation <id> --run <run_id>            # resume waiting
  modem ask --conversation <id> --run <run_id> --cancel
`,
            ),
    ).action(async (question: string | undefined, options: AskOptions) => {
        await executeAsk(question, options, dependencies);
    });
}

type AskMode = 'start' | 'resume' | 'cancel';

async function executeAsk(question: string | undefined, options: AskOptions, dependencies: CliCommandDependencies): Promise<void> {
    const { io } = dependencies;
    const clock = dependencies.clock ?? SYSTEM_CLI_CLOCK;
    const mode = resolveAskMode(question, options);
    const prompt = mode === 'start' ? await readPrompt(question, dependencies) : undefined;
    const deadline = clock.now() + options.timeout * 1000;
    const progress: AskProgress = {};
    if (options.run !== undefined && options.conversation !== undefined) {
        progress.handle = { conversation_id: options.conversation, run_id: options.run };
    }
    const connection = {
        remainingMs: () => deadline - clock.now(),
        onProgress: (text: string) => io.writeStderr(`${renderTerminalSafeText(text)}\n`),
    };
    try {
        await withModemMcp(dependencies, connection, async (client) => {
            if (prompt !== undefined) {
                await assertAgentAvailable(client);
                progress.idempotencyKey = options.idempotencyKey ?? randomUUID();
                progress.handle = await startAgentRun(client, prompt, progress.idempotencyKey, options.conversation);
                announceRun(progress.handle, options, dependencies);
            }
            const { handle } = progress;
            if (handle === undefined) throw new CliExit('Nothing to ask or resume', 3, { code: 'CLI_USAGE_ERROR' });
            if (mode === 'cancel') {
                const payload = { ...handle, status: await cancelAgentRun(client, handle) };
                await writeCommandResult(io, { operationId: 'ask.cancel', payload, renderText: renderAskText }, options);
                return;
            }
            if (options.wait) {
                await writeAskOutcome(await waitForAgentRun(client, handle, deadline, options, dependencies), options, dependencies);
                return;
            }
            const state = mode === 'resume' ? await readAgentRun(client, handle, 0) : { ...handle, status: 'working' };
            await writeAskOutcome(state, options, dependencies);
        });
    } catch (cause) {
        throw explainAskFailure(cause, mode, progress, options);
    }
}

/** Says on stderr, before anything blocks, that a run exists and how to come back to it. */
function announceRun(handle: AgentRunHandle, options: AskOptions, dependencies: CliCommandDependencies): void {
    const { io } = dependencies;
    const resume = renderArgv(createArgvPinner(io)(createResumeArgv(handle, options)));
    // Only a command that is about to wait mentions waiting; `--no-wait` says where the answer will be.
    io.writeStderr(
        options.wait
            ? `Modem agent run started. To stop waiting press Ctrl-C; resume with:\n  ${resume}\n`
            : `Modem agent run started. Get its answer with:\n  ${resume}\n`,
    );
}

/**
 * Long-polls the run until it ends. A poll that fails for a passing reason is tried again: the run goes on without
 * it, and giving up would invite the caller to pay for a second one. A spent budget is reported as still pending.
 */
async function waitForAgentRun(
    client: McpClient,
    handle: AgentRunHandle,
    deadline: number,
    options: AskOptions,
    dependencies: CliCommandDependencies,
): Promise<AgentRunState> {
    const clock = dependencies.clock ?? SYSTEM_CLI_CLOCK;
    const startedAt = clock.now();
    let failures = 0;
    let lastFailure: CliExit | undefined;
    while (true) {
        const pollStartedAt = clock.now();
        let nextPollAt = pollStartedAt + MINIMUM_POLL_SPACING_MS;
        try {
            const state = await readAgentRun(client, handle, (deadline - pollStartedAt) / 1000);
            if (isTerminalRunStatus(state.status)) return state;
            failures = 0;
            lastFailure = undefined;
        } catch (cause) {
            if (!isRetryablePollFailure(cause)) throw cause;
            failures += 1;
            lastFailure = cause;
            const requestedPollAt = clock.now() + requestedRetryDelayMs(cause);
            if (requestedPollAt > deadline) throw createRunPending(handle, options, lastFailure);
            nextPollAt = Math.max(pollStartedAt + pollRetryDelayMs(failures, cause), requestedPollAt);
        }
        // The server normally holds the request; if it answered at once, wait here instead of spinning.
        const wait = Math.min(nextPollAt, deadline) - clock.now();
        if (wait > 0) await clock.sleep(wait);
        if (clock.now() >= deadline) throw createRunPending(handle, options, lastFailure);
        const elapsed = `${Math.round((clock.now() - startedAt) / 1000)}s`;
        dependencies.io.writeStderr(
            lastFailure === undefined
                ? `Still working (${elapsed})...\n`
                : `The run could not be read (${lastFailure.code}); trying again (${elapsed})...\n`,
        );
    }
}

/**
 * Turns whatever stopped this command into a failure that says what is running and how to go on.
 *
 * Once a start call has been sent, its key is always in `error.details`, and once the run is known so are its ids,
 * the command that cancels it and the one that resumes it. A failure of a command that started a run is never
 * retryable as it stands, because repeating that command asks, and pays for, the question again.
 */
function explainAskFailure<Cause>(cause: Cause, mode: AskMode, progress: AskProgress, options: AskOptions): Cause | CliExit {
    const { handle, idempotencyKey } = progress;
    const failure = cause instanceof CliExit ? cause : undefined;
    if (failure === undefined && !(cause instanceof McpDeadlineReached)) return cause;
    if (handle === undefined) return explainStartFailure(failure, idempotencyKey, options);

    const known: Record<string, CliProtocolValue> = { ...handle, cancel_argv: createCancelArgv(handle) };
    if (idempotencyKey !== undefined) known.idempotency_key = idempotencyKey;
    if (mode === 'cancel') {
        if (failure !== undefined) return withDetails(failure, known, {});
        return new CliExit(`The cancellation was not confirmed within ${options.timeout}s`, 1, {
            code: 'CLI_MCP_UNAVAILABLE',
            retryable: true,
            safeDetails: known,
        });
    }
    if (failure === undefined) return withDetails(createRunPending(handle, options), known, {});
    if (RUN_ENDED_CODES.has(failure.code)) return withDetails(failure, known, {});
    const resume = { action: 'resume', argv: createResumeArgv(handle, options) } as const;
    // Beside a more urgent next step, such as signing in, the way back to the run is still needed.
    if (failure.nextStep !== undefined) known.resume_argv = resume.argv;
    if (failure.code === 'CLI_INTERRUPTED') {
        return new CliExit('Stopped waiting; the run is still going on the server', 6, {
            code: 'CLI_AGENT_RUN_INTERRUPTED',
            retryable: true,
            safeDetails: known,
            nextStep: resume,
        });
    }
    return withDetails(failure, known, {
        retryable: failure.exitCode === 6 || (mode === 'resume' && failure.retryable === true),
        nextStep: failure.nextStep ?? resume,
    });
}

/** A failure with no run id: the start call was not sent, was refused, or was sent and its answer never arrived. */
function explainStartFailure(cause: CliExit | undefined, idempotencyKey: string | undefined, options: AskOptions): CliExit {
    if (idempotencyKey === undefined) {
        if (cause === undefined) {
            return new CliExit(`The Modem MCP server did not answer within ${options.timeout}s; no run was started`, 1, {
                code: 'CLI_MCP_UNAVAILABLE',
                retryable: true,
            });
        }
        if (cause.code !== 'CLI_INTERRUPTED') return cause;
        return withDetails(cause, {}, { message: 'Interrupted before the run was started; nothing is running' });
    }
    if (cause === undefined) {
        return new CliExit(`The Modem agent did not confirm a run within ${options.timeout}s; one may be going`, 6, {
            code: 'CLI_AGENT_RUN_PENDING',
            retryable: true,
            idempotencyKey,
            safeDetails: { request_outcome: 'unknown' },
        });
    }
    // An answer this CLI cannot read is still an answer to a call that ran.
    const isUnknown = unknownOutcomeSchema.safeParse(cause.safeDetails).success || cause.code === 'CLI_MCP_RESPONSE_INVALID';
    if (!isUnknown) {
        // Refused or not sent: nothing is running, and the key is still good for the next attempt.
        return cause.retryable === true
            ? withDetails(cause, {}, { retryable: true, idempotencyKey })
            : withDetails(cause, { idempotency_key: idempotencyKey }, {});
    }
    return withDetails(
        cause,
        { request_outcome: 'unknown' },
        {
            message:
                cause.code === 'CLI_INTERRUPTED'
                    ? 'Interrupted while the run was starting; it may be going on the server'
                    : `The start of the run was not confirmed, so it may be going on the server (${describeCause(cause)})`,
            retryable: true,
            idempotencyKey,
        },
    );
}

/** The message under the wording the client added for tools that must not be called again; a keyed start may be. */
function describeCause(failure: CliExit): string {
    return failure.cause instanceof CliExit ? failure.cause.message : failure.message;
}

/** What {@link withDetails} may replace; anything left out keeps the failure's own value, except a next step it names. */
interface FailureChanges {
    readonly message?: string;
    readonly retryable?: boolean;
    readonly idempotencyKey?: string;
    readonly nextStep?: CliExit['nextStep'];
}

function withDetails(failure: CliExit, details: CliProtocolObject, changes: FailureChanges): CliExit {
    return new CliExit(changes.message ?? failure.message, failure.exitCode, {
        code: failure.code,
        status: failure.status,
        retryAfter: failure.retryAfter,
        requestId: failure.requestId,
        retryable: changes.retryable ?? failure.retryable,
        idempotencyKey: changes.idempotencyKey ?? failure.idempotencyKey,
        safeDetails: { ...failureDetailsSchema.safeParse(failure.safeDetails).data, ...details },
        fieldIssues: failure.fieldIssues,
        nextStep: changes.nextStep ?? failure.nextStep,
        cause: failure,
    });
}

function isTerminalRunStatus(status: string): boolean {
    return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** Emits a finished or deliberately unawaited run; turns a failed or cancelled run into its failure. */
async function writeAskOutcome(state: AgentRunState, options: AskOptions, dependencies: CliCommandDependencies): Promise<void> {
    const handle = { conversation_id: state.conversation_id, run_id: state.run_id };
    if (state.status === 'failed') {
        throw new CliExit(`The Modem agent run failed: ${state.error?.message ?? 'no reason was given'}`.slice(0, 2_000), 1, {
            code: 'CLI_AGENT_RUN_FAILED',
            retryable: state.error?.retryable === true,
            safeDetails: { ...handle, agent_error_code: state.error?.code },
        });
    }
    if (state.status === 'cancelled') {
        throw new CliExit('The Modem agent run was cancelled', 1, { code: 'CLI_AGENT_RUN_CANCELLED', safeDetails: handle });
    }
    const payload: AskPayload =
        state.status === 'completed'
            ? {
                  status: 'completed',
                  ...handle,
                  text: state.result?.text ?? '',
                  follow_up_hint: pinProfileInProse(
                      `To ask a follow-up, run \`modem ask\` with your question and --conversation ${handle.conversation_id}`,
                      getActiveProfile(dependencies.io),
                  ),
              }
            : { status: state.status, ...handle, resume_argv: createResumeArgv(handle, options) };
    await writeCommandResult(dependencies.io, { operationId: 'ask', payload, renderText: renderAskText }, options);
}

function renderAskText(payload: AskPayload): string {
    if (payload.status === 'completed') return payload.text ?? '';
    const lines = [`Run ${payload.run_id}: ${payload.status}`];
    if (payload.resume_argv !== undefined) lines.push(`Resume: ${renderArgv(payload.resume_argv)}`);
    return lines.join('\n');
}

/** The command that waits for this run again, as long as this one was asked to. */
function createResumeArgv(handle: AgentRunHandle, options: AskOptions): readonly string[] {
    const argv = createRunArgv(handle);
    return options.timeout === DEFAULT_ASK_TIMEOUT_SECONDS ? argv : [...argv, '--timeout', String(options.timeout)];
}

function createCancelArgv(handle: AgentRunHandle): readonly string[] {
    return [...createRunArgv(handle), '--cancel'];
}

function createRunArgv(handle: AgentRunHandle): readonly string[] {
    return ['modem', 'ask', '--conversation', handle.conversation_id, '--run', handle.run_id];
}

/** The wait ran out. Says so differently when the last polls failed, since the run's state is then not known. */
function createRunPending(handle: AgentRunHandle, options: AskOptions, lastFailure?: CliExit): CliExit {
    const message =
        lastFailure === undefined
            ? `The Modem agent has not finished after ${options.timeout}s; the run is still going`
            : `The Modem agent run could not be read when the ${options.timeout}s wait ended and may still be going (${lastFailure.message})`;
    return new CliExit(message, 6, {
        code: 'CLI_AGENT_RUN_PENDING',
        retryable: true,
        nextStep: { action: 'resume', argv: createResumeArgv(handle, options) },
    });
}

/** Decides what this invocation does, refusing combinations that would be ambiguous. */
function resolveAskMode(question: string | undefined, options: AskOptions): AskMode {
    const usage = (message: string): CliExit =>
        new CliExit(message, 3, { code: 'CLI_USAGE_ERROR', nextStep: { action: 'show_help', argv: ['modem', 'ask', '--help'] } });
    if (options.run !== undefined) {
        if (options.conversation === undefined) throw usage('--run needs --conversation: a run is named by both ids');
        if (question !== undefined) throw usage('A question cannot be combined with --run; drop --run to ask a follow-up');
        return options.cancel === true ? 'cancel' : 'resume';
    }
    if (options.cancel === true) throw usage('--cancel needs --conversation and --run');
    if (question === undefined) throw usage('Give a question, or --conversation and --run to resume a run');
    return 'start';
}

async function readPrompt(question: string | undefined, dependencies: CliCommandDependencies): Promise<string> {
    const text = question === '-' ? await dependencies.io.readStdin({ maxBytes: MAX_REQUEST_INPUT_BYTES }) : (question ?? '');
    const prompt = text.trim();
    if (prompt === '' || prompt.length > MAX_PROMPT_LENGTH) {
        throw new CliExit(`The question must be between 1 and ${MAX_PROMPT_LENGTH} characters`, 3, { code: 'CLI_ARGUMENT_INVALID' });
    }
    return prompt;
}

/** The agent tools are present only when the credential may invoke the agent; say that instead of "unknown tool". */
async function assertAgentAvailable(client: McpClient): Promise<void> {
    const tools = await client.listTools();
    if (tools.some((tool) => tool.name === AGENT_INVOKE_TOOL)) return;
    throw new CliExit('The Modem MCP server does not offer the Modem agent to this credential', 3, {
        code: 'CLI_AGENT_UNAVAILABLE',
        nextStep: { action: 'list_tools', argv: ['modem', 'mcp', 'tools'] },
    });
}
