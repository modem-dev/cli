import { randomUUID } from 'node:crypto';
import type { Command } from 'commander';
import { createArgvPinner } from '../auth/profile-argv.ts';
import { SYSTEM_CLI_CLOCK } from '../core/cli-clock.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import {
    AGENT_INVOKE_TOOL,
    AGENT_MAX_WAIT_SECONDS,
    cancelAgentRun,
    readAgentRun,
    startAgentRun,
    type AgentRunHandle,
    type AgentRunState,
} from '../mcp/agent-run.ts';
import { McpRequestAborted, type McpClient } from '../mcp/mcp-client.ts';
import { connectToModemMcp } from '../mcp/mcp-session.ts';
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
    /** Asks a follow-up in the same conversation; replace the placeholder with the question. */
    readonly follow_up_argv?: readonly string[];
}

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

async function executeAsk(question: string | undefined, options: AskOptions, dependencies: CliCommandDependencies): Promise<void> {
    const { io } = dependencies;
    const mode = resolveAskMode(question, options);
    const prompt = mode === 'start' ? await readPrompt(question, dependencies) : undefined;

    const abort = new AbortController();
    const unsubscribe = io.onInterrupt(() => abort.abort());
    let handle: AgentRunHandle | undefined;
    try {
        const { client } = await connectToModemMcp(dependencies, {
            signal: abort.signal,
            onProgress: (text) => io.writeStderr(`${renderTerminalSafeText(text)}\n`),
        });
        if (options.run !== undefined && options.conversation !== undefined) {
            handle = { conversation_id: options.conversation, run_id: options.run };
        }
        if (mode === 'cancel' && handle !== undefined) {
            const status = await cancelAgentRun(client, handle);
            await writeCommandResult(io, { operationId: 'ask.cancel', payload: { ...handle, status }, renderText: renderAskText }, options);
            return;
        }
        if (prompt !== undefined) {
            await assertAgentAvailable(client);
            handle = await startAgentRun(client, prompt, options.idempotencyKey ?? randomUUID(), options.conversation);
            // Only a command that is about to wait mentions waiting; `--no-wait` says where the answer will be.
            const resume = renderArgv(createArgvPinner(io)(createResumeArgv(handle)));
            io.writeStderr(
                options.wait
                    ? `Modem agent run started. To stop waiting press Ctrl-C; resume with:\n  ${resume}\n`
                    : `Modem agent run started. Get its answer with:\n  ${resume}\n`,
            );
        }
        if (handle === undefined) throw new CliExit('Nothing to ask or resume', 3, { code: 'CLI_USAGE_ERROR' });
        if (!options.wait) {
            const state = mode === 'resume' ? await readAgentRun(client, handle, 0) : { ...handle, status: 'working' };
            await writeAskOutcome(state, options, dependencies);
            return;
        }
        const state = await waitForAgentRun(client, handle, options.timeout, abort.signal, dependencies);
        await writeAskOutcome(state, options, dependencies);
    } catch (cause) {
        if (cause instanceof McpRequestAborted) {
            if (handle === undefined) {
                throw new CliExit('Interrupted before the run was confirmed started; nothing is known to be running', 1, {
                    code: 'CLI_INTERRUPTED',
                });
            }
            throw createRunPending(handle, 'CLI_AGENT_RUN_INTERRUPTED', 'Stopped waiting; the run is still going on the server');
        }
        throw cause;
    } finally {
        unsubscribe();
    }
}

/** Long-polls the run until it ends or the wait budget is spent; a spent budget returns the last (working) state. */
async function waitForAgentRun(
    client: McpClient,
    handle: AgentRunHandle,
    timeoutSeconds: number,
    interrupted: AbortSignal,
    dependencies: CliCommandDependencies,
): Promise<AgentRunState> {
    const clock = dependencies.clock ?? SYSTEM_CLI_CLOCK;
    const startedAt = clock.now();
    const deadline = startedAt + timeoutSeconds * 1000;
    let state: AgentRunState = { ...handle, status: 'working' };
    while (true) {
        const pollStartedAt = clock.now();
        state = await readAgentRun(client, handle, Math.min(AGENT_MAX_WAIT_SECONDS, (deadline - pollStartedAt) / 1000));
        if (isTerminalRunStatus(state.status)) return state;
        // An interrupt that arrived as the poll returned would otherwise wait out another full poll.
        if (interrupted.aborted) throw new McpRequestAborted();
        // The server normally holds the request; if it answered at once, wait here instead of spinning.
        const spacing = MINIMUM_POLL_SPACING_MS - (clock.now() - pollStartedAt);
        if (spacing > 0) await clock.sleep(spacing);
        if (clock.now() >= deadline) return state;
        dependencies.io.writeStderr(`Still working (${Math.round((clock.now() - startedAt) / 1000)}s)...\n`);
    }
}

function isTerminalRunStatus(status: string): boolean {
    return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** Emits a finished or deliberately unawaited run; turns a failed, cancelled or still-working run into its failure. */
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
    if (state.status !== 'completed' && options.wait) {
        throw createRunPending(
            handle,
            'CLI_AGENT_RUN_PENDING',
            `The Modem agent has not finished after ${options.timeout}s; the run is still going`,
        );
    }
    const payload: AskPayload =
        state.status === 'completed'
            ? {
                  status: 'completed',
                  ...handle,
                  text: state.result?.text ?? '',
                  follow_up_argv: ['modem', 'ask', '<follow-up question>', '--conversation', handle.conversation_id],
              }
            : { status: state.status, ...handle, resume_argv: createResumeArgv(handle) };
    await writeCommandResult(dependencies.io, { operationId: 'ask', payload, renderText: renderAskText }, options);
}

function renderAskText(payload: AskPayload): string {
    if (payload.status === 'completed') return payload.text ?? '';
    const lines = [`Run ${payload.run_id}: ${payload.status}`];
    if (payload.resume_argv !== undefined) lines.push(`Resume: ${renderArgv(payload.resume_argv)}`);
    return lines.join('\n');
}

function createResumeArgv(handle: AgentRunHandle): readonly string[] {
    return ['modem', 'ask', '--conversation', handle.conversation_id, '--run', handle.run_id];
}

function createRunPending(handle: AgentRunHandle, code: string, message: string): CliExit {
    return new CliExit(message, 6, {
        code,
        retryable: true,
        safeDetails: { ...handle, cancel_argv: [...createResumeArgv(handle), '--cancel'] },
        nextStep: { action: 'resume', argv: createResumeArgv(handle) },
    });
}

/** Decides what this invocation does, refusing combinations that would be ambiguous. */
function resolveAskMode(question: string | undefined, options: AskOptions): 'start' | 'resume' | 'cancel' {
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
