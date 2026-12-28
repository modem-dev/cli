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
        expect(data.follow_up_argv).toEqual(['modem', 'ask', '<follow-up question>', '--conversation', data.conversation_id]);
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
            error: { code: 'CLI_AGENT_RUN_PENDING', retryable: true, details: { cancel_argv: [...resumeArgv, '--cancel'] } },
            next_steps: [{ action: 'resume' }],
        });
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

    it('works over event-stream responses', async () => {
        const harness = createCliHarness();
        harness.fake.mcpResponseMode = 'sse';

        const result = await harness.run('ask', 'hello');

        expect(result.data()).toMatchObject({ status: 'completed' });
    });
});
