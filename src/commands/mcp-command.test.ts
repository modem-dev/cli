import { TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { createCliHarness } from '../testing/cli-harness.ts';
import { FAKE_CLAUDE_CONFIG_PATH, runFakeClaude } from '../testing/fake-claude.ts';

const TOPIC_ID = '0c9f8d7e-1111-4222-8333-444455556666';

describe('modem mcp tools and describe', () => {
    it('lists what the server reports, classified by its annotations', async () => {
        const harness = createCliHarness();

        const result = await harness.run('mcp', 'tools');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({
            server: { name: 'fake-modem', protocolVersion: '2025-06-18' },
            tools: expect.arrayContaining([
                { name: 'modem_agent_invoke', effect: 'destructive', description: 'Ask the Modem agent a question.' },
                { name: 'modem_docs', effect: 'read', description: 'Search the Modem documentation.' },
                { name: 'update_topic', effect: 'write', description: 'Change a topic.' },
            ]),
        });
        expect(harness.fake.requestsTo('/mcp')[0]?.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.fake_signature_\d+$/u);
    });

    it('discovers tools from the server rather than a built-in list', async () => {
        const harness = createCliHarness();
        harness.fake.tools = [{ name: 'brand_new_tool', description: 'Added after this CLI shipped.', inputSchema: { type: 'object' } }];

        const listed = await harness.run('mcp', 'tools');
        const called = await harness.run('mcp', 'call', 'brand_new_tool', '--input', '{"a":1}', '--yes');

        expect(listed.data().tools).toEqual([
            { name: 'brand_new_tool', effect: 'destructive', description: 'Added after this CLI shipped.' },
        ]);
        expect(called.data()).toMatchObject({ tool: 'brand_new_tool', structured_content: { echoed: { a: 1 } } });
    });

    it('shows one tool with its input schema and whether it needs confirmation', async () => {
        const result = await createCliHarness().run('mcp', 'describe', 'update_topic');

        expect(result.data()).toMatchObject({
            name: 'update_topic',
            effect: 'write',
            requires_confirmation: true,
            inputSchema: { type: 'object', required: ['topicId'] },
            annotations: { readOnlyHint: false, destructiveHint: false },
        });
    });

    it('fails with the listing command for a tool that does not exist', async () => {
        const result = await createCliHarness().run('mcp', 'describe', 'nope');

        expect(result.exitCode).toBe(4);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_MCP_TOOL_UNKNOWN' },
            next_steps: [{ action: 'list_tools', argv: ['modem', 'mcp', 'tools'] }],
        });
    });
});

describe('modem mcp call', () => {
    it('runs a read-only tool without confirmation and returns its result in the envelope', async () => {
        const result = await createCliHarness().run('mcp', 'call', 'modem_docs', '--input', '{"query":"sso"}');

        expect(result.exitCode).toBe(0);
        expect(result.envelope()).toMatchObject({
            ok: true,
            data: {
                tool: 'modem_docs',
                effect: 'read',
                structured_content: { pages: [{ title: 'Getting started' }] },
                content: [{ type: 'text', text: 'Getting started' }],
            },
            meta: { operation_id: 'mcp.call' },
        });
    });

    it('prints the tool text on a terminal', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });

        expect((await harness.run('mcp', 'call', 'modem_docs', '--input', '{"query":"sso"}')).stdout).toBe('Getting started\n');
    });

    it('refuses a writing tool without --yes and calls nothing', async () => {
        const harness = createCliHarness();
        const input = JSON.stringify({ topicId: TOPIC_ID, priority: 'high' });

        const result = await harness.run('mcp', 'call', 'update_topic', '--input', input);

        expect(result.exitCode).toBe(3);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_CONFIRMATION_REQUIRED', details: { tool: 'update_topic', effect: 'write' } },
            next_steps: [{ action: 'confirm', argv: ['modem', 'mcp', 'call', 'update_topic', '--input', input, '--yes'] }],
        });
        expect(harness.fake.requestsTo('/mcp').some((request) => request.body.includes('tools/call'))).toBe(false);
    });

    it('runs a writing tool with --yes', async () => {
        const harness = createCliHarness();

        const result = await harness.run('mcp', 'call', 'update_topic', '--input', JSON.stringify({ topicId: TOPIC_ID }), '--yes');

        expect(result.data()).toMatchObject({
            tool: 'update_topic',
            effect: 'write',
            structured_content: { updated: true, topicId: TOPIC_ID },
        });
    });

    it('asks a person at a terminal, and only "y" proceeds', async () => {
        const input = JSON.stringify({ topicId: TOPIC_ID });
        const declined = createCliHarness({ io: { stdinIsTTY: true, stderrIsTTY: true, answers: ['n'] } });
        const accepted = createCliHarness({ io: { stdinIsTTY: true, stderrIsTTY: true, answers: ['y'] } });

        expect((await declined.run('mcp', 'call', 'update_topic', '--input', input, '--json')).exitCode).toBe(3);
        expect((await accepted.run('mcp', 'call', 'update_topic', '--input', input, '--json')).exitCode).toBe(0);
        expect(accepted.io.prompts).toEqual(['update_topic changes Modem data. Run it? [y/N] ']);
    });

    it('treats a tool with no annotations as destructive', async () => {
        const harness = createCliHarness();
        harness.fake.tools = [{ name: 'mystery', description: 'No hints.', inputSchema: { type: 'object' } }];

        const result = await harness.run('mcp', 'call', 'mystery');

        expect(result.envelope().error).toMatchObject({ code: 'CLI_CONFIRMATION_REQUIRED', details: { effect: 'destructive' } });
    });

    it('--dry-run validates against the tool schema, reports the plan, and calls nothing', async () => {
        const harness = createCliHarness();

        const result = await harness.run(
            'mcp',
            'call',
            'update_topic',
            '--input',
            JSON.stringify({ topicId: TOPIC_ID, priority: 'high' }),
            '--dry-run',
        );

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual({
            dry_run: true,
            sent: false,
            tool: 'update_topic',
            effect: 'write',
            requires_confirmation: true,
            input: { topicId: TOPIC_ID, priority: 'high' },
            validation: { valid: true, checked_against_schema: true },
        });
        expect(harness.fake.requestsTo('/mcp').some((request) => request.body.includes('tools/call'))).toBe(false);
    });

    it('rejects input that does not match the tool schema, with field issues, before calling', async () => {
        const harness = createCliHarness();

        const result = await harness.run(
            'mcp',
            'call',
            'update_topic',
            '--input',
            '{"topicId":"not-a-uuid","priority":"urgent","extra":1}',
            '--yes',
        );

        expect(result.exitCode).toBe(3);
        const envelope = result.envelope();
        expect(envelope.error?.code).toBe('CLI_INPUT_INVALID');
        expect(JSON.stringify(envelope.error?.details)).toContain('/priority');
        expect(envelope.next_steps).toEqual([{ action: 'inspect_command_schema', argv: ['modem', 'mcp', 'describe', 'update_topic'] }]);
        expect(harness.fake.requestsTo('/mcp').some((request) => request.body.includes('tools/call'))).toBe(false);
    });

    it('reads input from a file or stdin', async () => {
        const fromFile = createCliHarness({ io: { files: { '/workspace/in.json': '{"query":"from file"}' } } });
        const fromStdin = createCliHarness({ io: { stdin: '{"query":"from stdin"}' } });

        await fromFile.run('mcp', 'call', 'modem_docs', '--input', '@in.json');
        await fromStdin.run('mcp', 'call', 'modem_docs', '--input', '-');

        expect(fromFile.fake.requestsTo('/mcp').at(-1)?.body).toContain('from file');
        expect(fromStdin.fake.requestsTo('/mcp').at(-1)?.body).toContain('from stdin');
    });

    it.each([
        ['{not json', 'CLI_INPUT_INVALID_JSON'],
        ['[1,2]', 'CLI_INPUT_INVALID'],
    ])('rejects input %s before connecting', async (input, code) => {
        const harness = createCliHarness();

        const result = await harness.run('mcp', 'call', 'modem_docs', '--input', input);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe(code);
        expect(harness.fake.requestsTo('/mcp')).toHaveLength(0);
    });

    it('turns a tool-level error into a failure that carries the tool text', async () => {
        const result = await createCliHarness().run(
            'mcp',
            'call',
            'modem_agent_get_run',
            '--input',
            '{"conversation_id":"c","run_id":"r"}',
        );

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_MCP_TOOL_ERROR',
            message: 'modem_agent_get_run reported an error: Run not found',
        });
    });

    it('works over an event-stream response and relays progress to stderr', async () => {
        const harness = createCliHarness();
        harness.fake.mcpResponseMode = 'sse';
        harness.fake.mcpProgressMessages = ['Searching docs'];

        const result = await harness.run('mcp', 'call', 'modem_docs', '--input', '{"query":"sso"}');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe('Searching docs\n');
        expect(result.data()).toMatchObject({ structured_content: { pages: [{ title: 'Getting started' }] } });
    });
});

describe('modem mcp: authentication', () => {
    it('mints a new access token once after a 401 and retries the request', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/mcp', () => Response.json({ error: 'invalid_token' }, { status: 401 }), 1, 'POST');

        const result = await harness.run('mcp', 'tools');

        expect(result.exitCode).toBe(0);
        expect(harness.fake.requestsTo('/oauth2/token')).toHaveLength(2);
        const authorizations = harness.fake.requestsTo('/mcp').map((request) => request.authorization);
        expect(authorizations[0]).not.toBe(authorizations[1]);
    });

    it('reports sign-in required when the refresh is refused too', async () => {
        const harness = createCliHarness();
        harness.fake.revokeAllSessions();

        const result = await harness.run('mcp', 'tools');

        expect(result.exitCode).toBe(2);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AUTH_REQUIRED' },
            next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
        });
    });

    it('reports a 503 as retryable', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/mcp', () => Response.json({ error: 'Service Unavailable' }, { status: 503 }));

        const result = await harness.run('mcp', 'tools');

        expect(result.exitCode).toBe(1);
        expect(result.envelope().error).toMatchObject({ code: 'CLI_MCP_UNAVAILABLE', retryable: true });
    });

    it('works with an API key from the environment', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });

        const result = await harness.run('mcp', 'tools');

        expect(result.exitCode).toBe(0);
        expect(harness.fake.requestsTo('/mcp')[0]).toMatchObject({ authorization: 'Bearer modem_fake_ci_key' });
    });

    it('never prints a token', async () => {
        const harness = createCliHarness();

        const result = await harness.run('mcp', 'call', 'modem_docs', '--input', '{"query":"x"}');

        expect(result.stdout + result.stderr).not.toMatch(/fake_access_token|fake_refresh_token/u);
    });
});

describe('modem mcp install / uninstall / status', () => {
    it('registers the server URL for a host and reports it, then removes it', async () => {
        const harness = createCliHarness({ signedIn: false });

        const installed = await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user');
        const status = await harness.run('mcp', 'status', '--host', 'cursor', '--scope', 'user');
        const removed = await harness.run('mcp', 'uninstall', '--host', 'cursor', '--scope', 'user');

        expect(installed.data()).toMatchObject({
            host: 'cursor',
            scope: 'user',
            state: 'installed',
            changed: true,
            path: `${TEST_CLI_HOME}/.cursor/mcp.json`,
            url: 'https://mcp.modem.dev/mcp',
        });
        expect(status.data()).toMatchObject({ state: 'installed', changed: false });
        expect(removed.data()).toMatchObject({ state: 'absent', changed: true });
        // Registration needs no sign-in and makes no request.
        expect(harness.fake.requests).toHaveLength(0);
    });

    it('follows MODEM_MCP_URL', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_MCP_URL: 'http://localhost:8787/mcp' } } });

        await harness.run('mcp', 'install', '--host', 'claude', '--scope', 'project');

        expect(JSON.parse(harness.io.files.get('/workspace/.mcp.json') ?? '')).toEqual({
            mcpServers: { modem: { type: 'http', url: 'http://localhost:8787/mcp' } },
        });
    });

    it('rejects an unknown host as a usage error', async () => {
        const result = await createCliHarness().run('mcp', 'install', '--host', 'emacs', '--scope', 'user');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe('CLI_ARGUMENT_INVALID');
    });

    it.each(['install', 'uninstall'])('%s needs --scope, and writes nothing without it', async (action) => {
        const harness = createCliHarness({ signedIn: false });

        const result = await harness.run('mcp', action, '--host', 'cursor');

        expect(result.exitCode).toBe(3);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_OPTION_REQUIRED' },
            next_steps: [{ argv: ['modem', 'mcp', action, '--help'] }],
        });
        expect([...harness.io.files.keys()].filter((file) => file.includes('mcp.json'))).toEqual([]);
    });

    it('status without --scope reports both scopes, as `skill status` does', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user');

        const cursor = await harness.run('mcp', 'status', '--host', 'cursor');
        const codex = await harness.run('mcp', 'status', '--host', 'codex');

        expect(cursor.exitCode).toBe(0);
        expect(cursor.data()).toMatchObject({
            host: 'cursor',
            url: 'https://mcp.modem.dev/mcp',
            installations: {
                project: { scope: 'project', state: 'absent', path: '/workspace/.cursor/mcp.json' },
                user: { scope: 'user', state: 'installed', path: `${TEST_CLI_HOME}/.cursor/mcp.json` },
            },
        });
        // Codex has no project scope: reported as such rather than failing the whole status.
        expect(codex.data()).toMatchObject({ installations: { project: null, user: { state: 'absent' } } });
    });

    it('status without --scope reads as one block per scope on a terminal', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true } });

        const result = await harness.run('mcp', 'status', '--host', 'codex');

        expect(result.stdout).toBe(
            [
                'codex (project): not supported',
                '',
                'codex (user): absent',
                `File: ${TEST_CLI_HOME}/.codex/config.toml`,
                'Server: https://mcp.modem.dev/mcp',
                '',
            ].join('\n'),
        );
    });

    it('keeps the clear refusal for Codex at project scope', async () => {
        const result = await createCliHarness({ signedIn: false }).run('mcp', 'install', '--host', 'codex', '--scope', 'project');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error).toMatchObject({
            code: 'CLI_MCP_HOST_SCOPE_UNSUPPORTED',
            message: expect.stringContaining('--scope user'),
        });
    });

    it('runs the claude CLI for Claude Code user scope and shows the command it ran', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true, runCommand: runFakeClaude } });

        const result = await harness.run('mcp', 'install', '--host', 'claude', '--scope', 'user');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(
            [
                'claude (user): installed (updated)',
                `File: ${FAKE_CLAUDE_CONFIG_PATH}`,
                'Ran: claude mcp add --transport http --scope user modem https://mcp.modem.dev/mcp',
                'Server: https://mcp.modem.dev/mcp',
                'No credential was written: the host signs in to Modem itself the first time it uses the server.',
                '',
            ].join('\n'),
        );
        expect(harness.fake.requests).toEqual([]);
    });

    it('keeps the print-only behaviour with --print, and when claude is not installed', async () => {
        const withBinary = createCliHarness({ signedIn: false, io: { runCommand: runFakeClaude } });
        const withoutBinary = createCliHarness({ signedIn: false });
        const argv = ['claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', 'modem', 'https://mcp.modem.dev/mcp'];

        const printed = await withBinary.run('mcp', 'install', '--host', 'claude', '--scope', 'user', '--print');
        const missing = await withoutBinary.run('mcp', 'install', '--host', 'claude', '--scope', 'user');

        expect(printed.data()).toMatchObject({ state: 'manual', changed: false, manual_argv: argv });
        expect(withBinary.io.commands).toEqual([]);
        expect(missing.data()).toMatchObject({ state: 'manual', changed: false, manual_argv: argv });
    });

    it('says so, with the command that checks, when Claude Code reports success but its file does not show it', async () => {
        const harness = createCliHarness({
            signedIn: false,
            telemetry: true,
            io: { stdoutIsTTY: true, runCommand: () => ({ code: 0, stdout: 'Added', stderr: '' }) },
        });

        const result = await harness.run('mcp', 'install', '--host', 'claude', '--scope', 'user');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('claude (user): not confirmed. Check with: claude mcp get modem');
        expect(harness.fake.telemetryEvents).toEqual([]);
    });

    it('uninstalls and reports status for Claude Code user scope from its file, running no health check', async () => {
        const harness = createCliHarness({
            signedIn: false,
            io: {
                files: {
                    [FAKE_CLAUDE_CONFIG_PATH]: JSON.stringify({
                        mcpServers: { modem: { type: 'http', url: 'https://mcp.modem.dev/mcp' } },
                    }),
                },
                runCommand: runFakeClaude,
            },
        });

        const status = await harness.run('mcp', 'status', '--host', 'claude', '--scope', 'user');
        const commandsAfterStatus = harness.io.commands.length;
        const removed = await harness.run('mcp', 'uninstall', '--host', 'claude', '--scope', 'user');

        expect(status.data()).toMatchObject({ state: 'installed', changed: false, path: FAKE_CLAUDE_CONFIG_PATH });
        expect(commandsAfterStatus).toBe(0);
        expect(removed.data()).toMatchObject({
            state: 'absent',
            changed: true,
            ran_argv: ['claude', 'mcp', 'remove', '--scope', 'user', 'modem'],
        });
    });
});
