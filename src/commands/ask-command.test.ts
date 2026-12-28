import { z } from 'zod';
import { cliProtocolValueSchema } from '../output/cli-output.ts';
import { createCliHarness } from '../testing/cli-harness.ts';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const toolCallSchema = z.object({
    method: z.literal('tools/call'),
    params: z.object({ name: z.string(), arguments: z.record(z.string(), cliProtocolValueSchema) }),
});

/** The JSON arguments of every `tools/call` the fake received for one tool. */
function toolCalls(harness: ReturnType<typeof createCliHarness>, toolName: string) {
    return harness.fake.requestsTo('/mcp').flatMap((request) => {
        const call = toolCallSchema.safeParse(request.body === '' ? undefined : JSON.parse(request.body));
        return call.success && call.data.params.name === toolName ? [call.data.params.arguments] : [];
    });
}

describe('modem ask', () => {
    it('invokes the agent, long-polls the run, and returns the answer', async () => {
        const harness = createCliHarness();
        harness.fake.agentPollsUntilComplete = 2;

        const result = await harness.run('ask', 'Which customers asked about SSO?');

        expect(result.exitCode).toBe(0);
        const data = result.data();
        expect(data).toMatchObject({ status: 'completed', text: 'Three customers asked about SSO this week.' });
        expect(data.follow_up_hint).toBe(
            `To ask a follow-up, run \`modem ask\` with your question and --conversation ${String(data.conversation_id)}`,
        );
        const [invoke] = toolCalls(harness, 'modem_agent_invoke');
        expect(invoke).toEqual({ prompt: 'Which customers asked about SSO?', idempotency_key: expect.stringMatching(UUID_PATTERN) });
        expect(toolCalls(harness, 'modem_agent_get_run')).toEqual([
            { conversation_id: data.conversation_id, run_id: data.run_id, wait_seconds: 25 },
            { conversation_id: data.conversation_id, run_id: data.run_id, wait_seconds: 25 },
            { conversation_id: data.conversation_id, run_id: data.run_id, wait_seconds: 25 },
        ]);
    });

    it('needs no --yes: asking is the explicit intent', async () => {
        const result = await createCliHarness().run('ask', 'hello');

        expect(result.exitCode).toBe(0);
    });

    it('writes the resume command and progress to stderr and only the answer to stdout on a terminal', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.agentPollsUntilComplete = 1;

        const result = await harness.run('ask', 'hello');

        expect(result.stdout).toBe('Three customers asked about SSO this week.\n');
        expect(result.stderr).toMatch(/Modem agent run started.*\n {2}modem ask --conversation \S+ --run \S+\n/u);
        expect(result.stderr).toContain('Still working (1s)...');
    });

    it('reads the question from stdin with -', async () => {
        const harness = createCliHarness({ io: { stdin: 'What changed this week?\n' } });

        await harness.run('ask', '-');

        expect(toolCalls(harness, 'modem_agent_invoke')[0]?.prompt).toBe('What changed this week?');
    });

    it('returns the run ids at once with --no-wait', async () => {
        const harness = createCliHarness();

        const result = await harness.run('ask', 'hello', '--no-wait');

        expect(result.exitCode).toBe(0);
        const data = result.data();
        expect(data).toMatchObject({ status: 'working' });
        expect(data.resume_argv).toEqual(['modem', 'ask', '--conversation', data.conversation_id, '--run', data.run_id]);
        expect(toolCalls(harness, 'modem_agent_get_run')).toEqual([]);
        // It is not waiting, so it neither says it is nor offers Ctrl-C; it says where the answer will be.
        expect(result.stderr).toBe(
            `Modem agent run started. Get its answer with:\n  modem ask --conversation ${String(data.conversation_id)} --run ${String(data.run_id)}\n`,
        );
    });

    it('exits 6 with the resume and cancel commands when the wait times out, and the run can be resumed', async () => {
        const harness = createCliHarness();
        harness.fake.agentPollsUntilComplete = 4;

        const timedOut = await harness.run('ask', 'hello', '--timeout', '3');

        expect(timedOut.exitCode).toBe(6);
        const envelope = timedOut.envelope();
        const resumeArgv = envelope.next_steps?.[0]?.argv ?? [];
        expect(envelope).toMatchObject({
            ok: false,
            error: { code: 'CLI_AGENT_RUN_PENDING', retryable: true, details: { cancel_argv: [...resumeArgv.slice(0, -2), '--cancel'] } },
            next_steps: [{ action: 'resume' }],
        });
        expect(resumeArgv.slice(-2)).toEqual(['--timeout', '3']);
        // The last poll asks the server to wait only as long as the budget has left.
        expect(toolCalls(harness, 'modem_agent_get_run').map((call) => call.wait_seconds)).toEqual([3, 2, 1]);

        const resumed = await harness.run(...resumeArgv.slice(1));
        expect(resumed.exitCode).toBe(0);
        expect(resumed.data()).toMatchObject({ status: 'completed', text: 'Three customers asked about SSO this week.' });
        expect(toolCalls(harness, 'modem_agent_invoke')).toHaveLength(1);
    });

    it('Ctrl-C stops the waiting, not the run: exit 6 with the resume command', async () => {
        const harness = createCliHarness();
        harness.fake.agentPollsUntilComplete = 100;
        harness.fake.onRequest = (request) => {
            if (request.body.includes('modem_agent_get_run')) harness.io.interrupt();
        };

        const result = await harness.run('ask', 'hello');

        expect(result.exitCode).toBe(6);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AGENT_RUN_INTERRUPTED', message: 'Stopped waiting; the run is still going on the server' },
            next_steps: [{ action: 'resume', argv: expect.arrayContaining(['--run']) }],
        });
        expect(harness.fake.agentRuns[0]?.status).toBe('working');
        expect(toolCalls(harness, 'modem_agent_cancel_run')).toEqual([]);
    });

    it('--cancel cancels the named run', async () => {
        const harness = createCliHarness();
        const started = (await harness.run('ask', 'hello', '--no-wait')).data();

        const result = await harness.run(
            'ask',
            '--conversation',
            String(started.conversation_id),
            '--run',
            String(started.run_id),
            '--cancel',
        );

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ status: 'cancelled', run_id: started.run_id });
        expect(harness.fake.agentRuns[0]?.status).toBe('cancelled');
    });

    it('asks a follow-up in the same conversation with send_message', async () => {
        const harness = createCliHarness();
        const first = (await harness.run('ask', 'hello')).data();

        const followUp = await harness.run('ask', 'and on enterprise?', '--conversation', String(first.conversation_id));

        expect(followUp.exitCode).toBe(0);
        expect(toolCalls(harness, 'modem_agent_send_message')).toEqual([
            { conversation_id: first.conversation_id, prompt: 'and on enterprise?', idempotency_key: expect.stringMatching(UUID_PATTERN) },
        ]);
        expect(followUp.data().conversation_id).toBe(first.conversation_id);
    });

    it('reuses an explicit idempotency key so a retried start does not start a second run', async () => {
        const harness = createCliHarness();

        await harness.run('ask', 'hello', '--no-wait', '--idempotency-key', 'retry-1');
        await harness.run('ask', 'hello', '--no-wait', '--idempotency-key', 'retry-1');

        expect(harness.fake.agentRuns).toHaveLength(1);
    });

    it('reports a failed run with the agent error and whether to retry', async () => {
        const harness = createCliHarness();
        harness.fake.agentOutcome = 'failed';

        const result = await harness.run('ask', 'hello');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_AGENT_RUN_FAILED',
            message: 'The Modem agent run failed: The model call failed',
            retryable: true,
            details: { agent_error_code: 'model_error' },
        });
    });

    it('says the agent is unavailable when the server does not offer it to this credential', async () => {
        const harness = createCliHarness();
        harness.fake.tools = harness.fake.tools.filter((tool) => !tool.name.startsWith('modem_agent_'));

        const result = await harness.run('ask', 'hello');

        expect(result.exitCode).toBe(3);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AGENT_UNAVAILABLE' },
            next_steps: [{ action: 'list_tools', argv: ['modem', 'mcp', 'tools'] }],
        });
    });

    it.each([
        [['ask'], 'Give a question'],
        [['ask', '--run', 'r1'], '--run needs --conversation'],
        [['ask', 'q', '--conversation', 'c', '--run', 'r'], 'cannot be combined with --run'],
        [['ask', '--cancel'], '--cancel needs'],
        [['ask', '   '], 'between 1 and'],
    ])('rejects %j before contacting the server', async (argv, message) => {
        const harness = createCliHarness();

        const result = await harness.run(...argv);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.message).toContain(message);
        expect(harness.fake.requests).toHaveLength(0);
    });

    it.each([
        [['ask', '--run', 'r1', '--conversation', 'c1', '--cancel', 'q'], 'cannot be combined with --run'],
        [['ask', '--conversation', 'c1'], 'Give a question'],
        [['ask', 'q', '--conversation', 'c1', '--cancel'], '--cancel needs'],
        [['ask', 'x'.repeat(200_001)], 'between 1 and'],
    ])('rejects a combination that would be ambiguous or too long (%#)', async (argv, message) => {
        const harness = createCliHarness();

        const result = await harness.run(...argv);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.message).toContain(message);
        expect(harness.fake.requests).toHaveLength(0);
    });

    it('reports a run someone cancelled as cancelled, not as an empty answer', async () => {
        const harness = createCliHarness();
        const started = (await harness.run('ask', 'hello', '--no-wait')).data();
        const ids = ['--conversation', String(started.conversation_id), '--run', String(started.run_id)];
        await harness.run('ask', ...ids, '--cancel');

        const result = await harness.run('ask', ...ids);

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_AGENT_RUN_CANCELLED',
            retryable: false,
            details: { conversation_id: started.conversation_id, run_id: started.run_id },
        });
    });

    it('checks a run once with --no-wait, and says how to come back while it works', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.agentPollsUntilComplete = 1;
        await harness.run('ask', 'hello', '--no-wait');
        const run = harness.fake.agentRuns[0];
        const ids = ['--conversation', String(run?.conversationId), '--run', String(run?.runId)];

        const working = await harness.run('ask', ...ids, '--no-wait');
        const finished = await harness.run('ask', ...ids, '--no-wait');

        expect(working.exitCode).toBe(0);
        expect(working.stdout).toBe(`Run ${String(run?.runId)}: working\nResume: modem ask ${ids.join(' ')}\n`);
        expect(finished.stdout).toBe('Three customers asked about SSO this week.\n');
    });

    it('interrupted while its sign-in is being refreshed still says how to come back to the run', async () => {
        const harness = createCliHarness();
        harness.fake.onRequest = (request) => {
            if (request.path === '/agent/identity') harness.io.interrupt();
            if (!request.body.includes('modem_agent_get_run')) return;
            harness.fake.expireAccessTokens();
            harness.fake.expireAssertions();
        };

        const result = await harness.run('ask', 'hello');

        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(1);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AGENT_RUN_INTERRUPTED', details: { run_id: harness.fake.agentRuns[0]?.runId } },
        });
        harness.fake.onRequest = undefined;
        expect((await harness.run('auth', 'status')).exitCode).toBe(0);
    });

    it('interrupted before the run was started says nothing is running', async () => {
        const harness = createCliHarness();
        harness.fake.onRequest = (request) => {
            if (request.body.includes('tools/list')) harness.io.interrupt();
        };

        const result = await harness.run('ask', 'hello');

        expect(result.exitCode).toBe(130);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_INTERRUPTED',
            message: 'Interrupted before the run was started; nothing is running',
        });
        expect(harness.fake.agentRuns).toHaveLength(0);
    });

    it('fails rather than print an empty answer when the run cannot be read', async () => {
        const harness = createCliHarness();
        harness.fake.onRequest = (request) => {
            if (!request.body.includes('modem_agent_get_run')) return;
            harness.fake.failNext('/mcp', () =>
                Response.json({
                    jsonrpc: '2.0',
                    id: z.object({ id: z.number() }).parse(JSON.parse(request.body)).id,
                    result: { content: [{ type: 'text', text: 'hm' }], structuredContent: { state: 'done' } },
                }),
            );
        };

        const result = await harness.run('ask', 'hello');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error?.code).toBe('CLI_MCP_RESPONSE_INVALID');
    });

    it('takes the answer from the text when a server sends it nowhere else', async () => {
        const harness = createCliHarness();
        harness.fake.onRequest = (request) => {
            if (!request.body.includes('modem_agent_get_run')) return;
            const run = harness.fake.agentRuns[0];
            harness.fake.failNext('/mcp', () =>
                Response.json({
                    jsonrpc: '2.0',
                    id: z.object({ id: z.number() }).parse(JSON.parse(request.body)).id,
                    result: {
                        content: [{ type: 'text', text: 'Only in text' }],
                        structuredContent: { conversation_id: run?.conversationId, run_id: run?.runId, status: 'completed' },
                    },
                }),
            );
        };

        expect((await harness.run('ask', 'hello')).data()).toMatchObject({ status: 'completed', text: 'Only in text' });
    });

    it('works over event-stream responses', async () => {
        const harness = createCliHarness();
        harness.fake.mcpResponseMode = 'sse';

        const result = await harness.run('ask', 'hello');

        expect(result.data()).toMatchObject({ status: 'completed' });
    });

    /** Runs `act` when the n-th call of one tool arrives, before the fake answers it. */
    function onToolCall(harness: ReturnType<typeof createCliHarness>, toolName: string, act: (count: number) => void): void {
        let count = 0;
        harness.fake.onRequest = (request) => {
            if (!request.body.includes('tools/call') || !request.body.includes(`"${toolName}"`)) return;
            count += 1;
            act(count);
        };
    }

    const badGateway = (): Response => new Response('bad gateway', { status: 502 });

    it('keeps waiting for the run through failed polls', async () => {
        const harness = createCliHarness();
        harness.fake.agentPollsUntilComplete = 0;
        onToolCall(harness, 'modem_agent_get_run', (count) => {
            if (count <= 2) harness.fake.failNext('/mcp', badGateway);
        });

        const result = await harness.run('ask', 'hello');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ status: 'completed' });
        expect(harness.clock.sleeps).toEqual([1000, 2000]);
        expect(result.stderr).toContain('The run could not be read (CLI_MCP_UNAVAILABLE); trying again (1s)...');
        expect(toolCalls(harness, 'modem_agent_invoke')).toHaveLength(1);
    });

    it('exits 6 with the resume command when the run cannot be read until the deadline', async () => {
        const harness = createCliHarness();
        onToolCall(harness, 'modem_agent_get_run', () => harness.fake.failNext('/mcp', badGateway));

        const result = await harness.run('ask', 'hello', '--timeout', '20');

        expect(result.exitCode).toBe(6);
        const run = harness.fake.agentRuns[0];
        const [invoke] = toolCalls(harness, 'modem_agent_invoke');
        const ids = ['--conversation', String(run?.conversationId), '--run', String(run?.runId)];
        expect(result.envelope()).toMatchObject({
            error: {
                code: 'CLI_AGENT_RUN_PENDING',
                message: expect.stringContaining('could not be read'),
                retryable: true,
                details: {
                    conversation_id: run?.conversationId,
                    run_id: run?.runId,
                    idempotency_key: invoke?.idempotency_key,
                    cancel_argv: ['modem', 'ask', ...ids, '--cancel'],
                },
            },
            next_steps: [{ action: 'resume', argv: ['modem', 'ask', ...ids, '--timeout', '20'] }],
        });
    });

    const rateLimited = (seconds: string) => (): Response => new Response('', { status: 429, headers: { 'retry-after': seconds } });

    it('stops at once when a poll is told to wait past the timeout', async () => {
        const harness = createCliHarness();
        onToolCall(harness, 'modem_agent_get_run', () => harness.fake.failNext('/mcp', rateLimited('60')));

        const result = await harness.run('ask', 'hello', '--timeout', '20');

        expect(toolCalls(harness, 'modem_agent_get_run')).toHaveLength(1);
        expect(harness.clock.sleeps).toEqual([]);
        expect(result.exitCode).toBe(6);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AGENT_RUN_PENDING', retryable: true },
            next_steps: [{ action: 'resume', argv: expect.arrayContaining(['--run', harness.fake.agentRuns[0]?.runId]) }],
        });
    });

    it('counts Retry-After from the refusal, not from when the poll was sent', async () => {
        const harness = createCliHarness();
        harness.fake.agentPollsUntilComplete = 0;
        onToolCall(harness, 'modem_agent_get_run', (count) => {
            if (count > 1) return;
            harness.fake.failNext('/mcp', () => {
                harness.clock.advance(8_000);
                return rateLimited('10')();
            });
        });

        const result = await harness.run('ask', 'hello');

        expect(result.data()).toMatchObject({ status: 'completed' });
        expect(harness.clock.sleeps).toEqual([10_000]);
    });

    it('a poll that fails for good still names the run, and is not retryable as a new question', async () => {
        const harness = createCliHarness();
        onToolCall(harness, 'modem_agent_get_run', () => harness.fake.failNext('/mcp', () => new Response('', { status: 400 })));

        const result = await harness.run('ask', 'hello');

        expect(result.exitCode).toBe(3);
        const run = harness.fake.agentRuns[0];
        expect(result.envelope()).toMatchObject({
            error: {
                code: 'CLI_MCP_REQUEST_FAILED',
                retryable: false,
                details: { run_id: run?.runId, idempotency_key: expect.stringMatching(UUID_PATTERN) },
            },
            next_steps: [{ action: 'resume', argv: expect.arrayContaining(['--run', run?.runId]) }],
        });
    });

    it('a start whose answer is lost reports the key it was sent with', async () => {
        const harness = createCliHarness();
        onToolCall(harness, 'modem_agent_invoke', () => harness.fake.failNext('/mcp', badGateway));

        const result = await harness.run('ask', 'hello');

        const [invoke] = toolCalls(harness, 'modem_agent_invoke');
        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_MCP_UNAVAILABLE',
            retryable: true,
            message: expect.stringContaining('may be going on the server'),
            details: { request_outcome: 'unknown', idempotency_key: invoke?.idempotency_key },
        });
    });

    it('a start the server refuses is not reported as one that may be running', async () => {
        const harness = createCliHarness();
        onToolCall(harness, 'modem_agent_invoke', () => harness.fake.failNext('/mcp', () => new Response('', { status: 400 })));

        const error = (await harness.run('ask', 'hello', '--idempotency-key', 'k1')).envelope().error;

        expect(error).toMatchObject({ code: 'CLI_MCP_REQUEST_FAILED', details: { idempotency_key: 'k1' } });
        expect(error?.details).not.toHaveProperty('request_outcome');
    });

    it('interrupted while the start call is in flight says a run may be going, and with which key', async () => {
        const harness = createCliHarness();
        onToolCall(harness, 'modem_agent_invoke', () => harness.io.interrupt('SIGTERM'));

        const result = await harness.run('ask', 'hello');

        const [invoke] = toolCalls(harness, 'modem_agent_invoke');
        expect(result.exitCode).toBe(143);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_INTERRUPTED',
            message: expect.stringContaining('may be going on the server'),
            details: { request_outcome: 'unknown', idempotency_key: invoke?.idempotency_key },
        });
    });

    it('ends the MCP session after the answer was written', async () => {
        const harness = createCliHarness();
        harness.fake.mcpUseSessions = true;
        let stdoutAtClose = '';
        harness.fake.onRequest = (request) => {
            if (request.method === 'DELETE') stdoutAtClose = harness.io.stdout.join('');
        };

        await harness.run('ask', 'hello');

        expect(stdoutAtClose).toContain('Three customers asked about SSO this week.');
    });

    describe('against a server that stops answering', () => {
        beforeEach(() => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        });
        afterEach(() => {
            vi.useRealTimers();
        });

        /** Runs `ask --timeout 5` with every request whose body contains `needle` left unanswered. */
        async function askWithStalled(needle: string, ...argv: string[]) {
            const harness = createCliHarness();
            let isStalled = false;
            harness.fake.onRequest = (request) => {
                if (!request.body.includes(needle)) return;
                isStalled = true;
                harness.fake.failNext('/mcp', () => new Promise<Response>(() => undefined));
            };
            const running = harness.run('ask', ...argv, '--timeout', '5');
            await vi.waitFor(() => expect(isStalled).toBe(true));
            await vi.advanceTimersByTimeAsync(5_000);
            return running;
        }

        it('--timeout bounds a poll, and the run can be resumed', async () => {
            const result = await askWithStalled('modem_agent_get_run', 'hello');

            expect(result.exitCode).toBe(6);
            expect(result.envelope()).toMatchObject({
                error: { code: 'CLI_AGENT_RUN_PENDING', details: { idempotency_key: expect.stringMatching(UUID_PATTERN) } },
                next_steps: [{ action: 'resume', argv: expect.arrayContaining(['--run', '--timeout', '5']) }],
            });
        });

        it('--timeout bounds the start call, whose outcome is then unknown', async () => {
            const result = await askWithStalled('modem_agent_invoke', 'hello', '--idempotency-key', 'k1');

            expect(result.exitCode).toBe(6);
            expect(result.envelope().error).toMatchObject({
                code: 'CLI_AGENT_RUN_PENDING',
                details: { request_outcome: 'unknown', idempotency_key: 'k1' },
            });
        });

        it('--timeout bounds the connection, before which nothing was started', async () => {
            const result = await askWithStalled('initialize', 'hello');

            expect(result.exitCode).toBe(1);
            expect(result.envelope().error).toMatchObject({
                code: 'CLI_MCP_UNAVAILABLE',
                message: 'The Modem MCP server did not answer within 5s; no run was started',
            });
        });

        it('--timeout bounds a cancellation', async () => {
            const result = await askWithStalled('modem_agent_cancel_run', '--conversation', 'c1', '--run', 'r1', '--cancel');

            expect(result.exitCode).toBe(1);
            expect(result.envelope().error).toMatchObject({
                message: 'The cancellation was not confirmed within 5s',
                retryable: true,
                details: { run_id: 'r1' },
            });
        });
    });
});

describe('modem ask on a terminal', () => {
    it('prints tabs and CRLF in an answer as layout, not as escapes', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.agentAnswer = 'Name\tCount\r\nAcme\t3\r\n';

        const { stdout } = await harness.run('ask', 'Who asked?');

        expect(stdout).toBe('Name    Count\nAcme    3\n');
    });

    it('says how to cancel a run it stopped waiting for', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true, stderrIsTTY: true } });
        harness.fake.agentPollsUntilComplete = 1_000;

        const { stderr, exitCode } = await harness.run('ask', 'Who asked?', '--timeout', '3');

        expect(exitCode).toBe(6);
        expect(stderr).toMatch(/^  to cancel: modem ask --conversation \S+ --run \S+ --cancel$/mu);
    });
});
