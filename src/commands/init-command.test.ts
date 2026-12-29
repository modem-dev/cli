import { readFileSync } from 'node:fs';
import path from 'node:path';
import { TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { AGENT_SETUP_GUIDE } from '../onboarding/agent-guide.ts';
import { MODEM_CLI_SKILL_PATH } from '../package-assets.ts';
import { createModemCliCommand } from '../program.ts';
import { createCliHarness } from '../testing/cli-harness.ts';
import { runFakeClaude } from '../testing/fake-claude.ts';

/** The lists drawn, without the one-line "working" frames shown during a wait and the empty frames that clear them. */
const listFrames = (frames: readonly (readonly string[])[]): readonly (readonly string[])[] => frames.filter((frame) => frame.length > 1);

describe('modem init: agent guide', () => {
    it('prints the Markdown guide off a terminal, without signing in, requesting or writing anything', async () => {
        const harness = createCliHarness({ signedIn: false });
        const filesBefore = [...harness.io.files.keys()];

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(AGENT_SETUP_GUIDE);
        expect(result.stderr).toBe('');
        expect(harness.fake.requests).toHaveLength(0);
        expect([...harness.io.files.keys()]).toEqual(filesBefore);
    });

    it('wraps the guide in the envelope with --json', async () => {
        const result = await createCliHarness({ signedIn: false }).run('init', '--json');

        expect(result.envelope()).toMatchObject({ ok: true, data: { guide: AGENT_SETUP_GUIDE }, meta: { operation_id: 'init.guide' } });
    });

    it.each(['CLAUDECODE', 'CURSOR_AGENT', 'AI_AGENT'])(
        'prints the guide on a terminal when %s marks the caller as an agent',
        async (variable) => {
            const harness = createCliHarness({ signedIn: false, io: { stdinIsTTY: true, stdoutIsTTY: true, env: { [variable]: '1' } } });

            const result = await harness.run('init');

            expect(result.stdout).toBe(AGENT_SETUP_GUIDE);
            expect(harness.io.prompts).toEqual([]);
        },
    );

    it('--guide forces the guide on a terminal', async () => {
        const harness = createCliHarness({ signedIn: false, io: { stdinIsTTY: true, stdoutIsTTY: true } });

        expect((await harness.run('init', '--guide')).stdout).toBe(AGENT_SETUP_GUIDE);
    });

    it('ships the same guide as the bundled skill reference', () => {
        const reference = readFileSync(path.join(MODEM_CLI_SKILL_PATH, 'references', 'agent-setup.md'), 'utf8');

        expect(reference).toBe(AGENT_SETUP_GUIDE);
    });

    it('tells the agent to stay out of the directory the CLI really keeps sign-ins in', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'staging');
        await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await harness.run('--profile', 'staging', 'auth', 'login', '--email', 'ada@example.test', '--no-wait');
        // Where the CLI itself wrote each profile's pending sign-in, written as the guide writes a path.
        const directories = [...harness.io.files.keys()]
            .filter((file) => file.endsWith('/pending-login.json'))
            .map((file) => `${path.dirname(file).replace(TEST_CLI_HOME, '~')}/`);

        expect(directories.sort()).toEqual(['~/.modem/', '~/.modem/profiles/staging/']);
        expect(AGENT_SETUP_GUIDE).toContain('never read or print anything under\n  `~/.modem/`');
        expect(AGENT_SETUP_GUIDE).toContain('`~/.modem/profiles/<name>/`');
        expect(AGENT_SETUP_GUIDE).not.toContain('.config/modem');
    });

    it('creates the first automation as the person, through the MCP tool, and validates before it writes', () => {
        // `automations create-public` accepts only an organization API key, so a person's sign-in gets 403 there.
        expect(AGENT_SETUP_GUIDE).not.toContain('create-public');
        const commands = AGENT_SETUP_GUIDE.split('\n').filter((line) => line.startsWith('    modem mcp call create_automation'));
        expect(commands.map((line) => line.trim())).toEqual([
            'modem mcp call create_automation --input @<file> --dry-run --json',
            'modem mcp call create_automation --input @<file> --yes --json',
        ]);
        expect(AGENT_SETUP_GUIDE).toContain('never retry a create that may have succeeded');
    });

    it('puts the destination and schedule the person chose ahead of the template, before anything is created', () => {
        const chosen = AGENT_SETUP_GUIDE.indexOf('What the person chose replaces what the template says');
        const create = AGENT_SETUP_GUIDE.indexOf('modem mcp call create_automation --input @<file> --yes --json');
        expect(chosen).toBeGreaterThan(-1);
        expect(chosen).toBeLessThan(create);
        // A template whose mode is `any` lets a run post somewhere other than the place the person named.
        expect(AGENT_SETUP_GUIDE).toContain("mode `specific` and their destination, and drop the template's entries");
        expect(AGENT_SETUP_GUIDE).toContain('go on only\nwhen they agree');
    });

    it('names only commands and options that exist', () => {
        const harness = createCliHarness({ signedIn: false });
        const program = createModemCliCommand({ io: harness.io, fetchImplementation: harness.fake.fetch });
        const commandLines = AGENT_SETUP_GUIDE.split('\n')
            .filter((line) => line.startsWith('    modem '))
            .map((line) => line.trim().split(/\s+/u).slice(1));
        expect(commandLines.length).toBeGreaterThan(8);

        for (const words of commandLines) {
            let command = program;
            for (const word of words) {
                if (word.startsWith('-') || word.startsWith('<') || word.startsWith('"')) break;
                const child = command.commands.find((candidate) => candidate.name() === word);
                if (child === undefined) break;
                command = child;
            }
            const known = new Set(command.options.flatMap((option) => [option.long, option.short]));
            const unknownFlags = words.filter((word) => word.startsWith('--') && !known.has(word));
            expect({ command: words.join(' '), unknownFlags }).toEqual({ command: words.join(' '), unknownFlags: [] });
            expect(command).not.toBe(program);
        }
    });
});

describe('modem init: interactive setup', () => {
    it('registers the MCP server with Claude Code by running its CLI, and says which command it ran', async () => {
        const harness = createCliHarness({
            io: {
                stdinIsTTY: true,
                stdoutIsTTY: true,
                answers: ['', '', 'claude'],
                runCommand: runFakeClaude,
            },
        });

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(
            'Claude Code: Registered by running `claude mcp add --transport http --scope user modem https://mcp.modem.dev/mcp`',
        );
        expect(harness.io.commands.filter((call) => call.command === 'claude').map((call) => call.args.slice(0, 2))).toEqual([
            ['mcp', 'add'],
        ]);
    });

    it('walks a new person from sign-in to a connected integration, skill and MCP registration', async () => {
        const harness = createCliHarness({
            signedIn: false,
            io: { stdinIsTTY: true, stdoutIsTTY: true, answers: ['ada@example.test', 'BCDF-GHJK', 'slack', 'claude', 'cursor'] },
        });
        harness.fake.autoApproveClaims = true;
        // Reads: the wizard's list, the connect lookup, then one poll.
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Step 1 of 4: sign in');
        expect(result.stderr).toMatch(/https:\/\/app\.modem\.dev\/cli\/agent-claim\?token=cat_attempt_\d+/u);
        expect(result.stderr).toContain('Signed in as ada@example.test, working in Acme (acme). To work in another, run: modem org switch');
        expect(result.stderr).toContain('Step 4 of 4: Modem MCP server');
        expect(result.stderr).toContain('https://app.modem.dev/connect/slack');
        expect(result.stderr).toContain('Slack is connected.');
        expect(result.stderr).toContain(`Claude Code: Installed in ${TEST_CLI_HOME}/.claude/skills/modem-cli`);
        expect(result.stderr).toContain(`Cursor: Registered in ${TEST_CLI_HOME}/.cursor/mcp.json`);
        // Nothing is found on this machine, so no row is marked and Enter would pick nothing.
        expect(result.stderr).toContain(
            ['Install the skill for:', '  ○ 1  Claude Code   not found', '  ○ 2  Codex         not found'].join('\n'),
        );
        expect(harness.io.prompts).toEqual([
            'Your email (your Modem account, or the one to sign up with): ',
            'Code shown on the page: ',
            'Numbers or names to pick, or Enter for none: ',
            'Numbers or names to pick, or Enter for none: ',
            // Installing the skill made Claude Code's folder, so the last step suggests it.
            'Enter takes the ones marked ●. Or numbers or names to pick, or n for none: ',
        ]);
        // stdout carries only the end-of-setup summary.
        expect(result.stdout).toContain('Modem is set up.');
        expect(result.stdout).toContain('✓ Integrations         slack');
        expect(result.stdout).toContain('✓ Skill installed for  claude (user)');
        expect(result.stdout).toContain('✓ MCP registered in    cursor (user)');
        // A copy, not a link: an `npx` run's package directory does not outlive the run.
        expect(harness.io.links.size).toBe(0);
        expect(harness.io.files.get(`${TEST_CLI_HOME}/.claude/skills/modem-cli/SKILL.md`)).toBe(
            readFileSync(path.join(MODEM_CLI_SKILL_PATH, 'SKILL.md'), 'utf8'),
        );
    });

    it('is safe to run again: nothing is repeated for a finished setup', async () => {
        const harness = createCliHarness({ io: { stdinIsTTY: true, stdoutIsTTY: true, answers: ['', ''] } });
        for (const row of harness.fake.integrations) harness.fake.connectIntegration(row.slug);

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Already signed in as ada@example.test, working in Acme (acme).');
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
        // Every integration is connected, so the wizard does not ask which to connect.
        expect(harness.io.prompts).toHaveLength(2);
    });

    it('signs in to the organization the person picks on the claim page and connects integrations there', async () => {
        const harness = createCliHarness({
            signedIn: false,
            io: { stdinIsTTY: true, stdoutIsTTY: true, answers: ['ada@example.test', 'BCDF-GHJK', '', '', ''] },
        });
        harness.fake.memberships.push({
            id: 'org_2',
            workosOrganizationId: 'org_01GLOBEX',
            slug: 'globex',
            name: 'Globex',
            role: 'member',
        });
        harness.fake.onRequest = (request) => {
            // The person picks Globex on the claim page and approves before typing the code it shows.
            if (request.path === '/agent/identity/claim/complete') harness.fake.approveClaim('globex');
        };

        const result = await harness.run('init');

        expect(result.stderr).toContain('working in Globex (globex).');
        expect(harness.storedCredential()).toMatchObject({ person: { workos_organization_id: 'org_01GLOBEX' } });
        expect(result.stdout).toContain('✓ Organization         Globex (globex)');
    });

    it('reports an integration that did not connect in time as pending and finishes the setup', async () => {
        const harness = createCliHarness({ io: { stdinIsTTY: true, stdoutIsTTY: true, answers: ['slack', '', '', ''] } });

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Slack is not connected yet. Check later with: modem integrations connect slack --no-open');
        expect(result.stdout).toContain('Modem setup is not finished.');
    });

    it('skips an optional step that fails and says how to look into it', async () => {
        const harness = createCliHarness({
            io: {
                stdinIsTTY: true,
                stdoutIsTTY: true,
                answers: ['', 'claude', ''],
                files: { [`${TEST_CLI_HOME}/.claude/skills/modem-cli`]: 'a real file in the way' },
            },
        });

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('(CLI_SKILL_INSTALL_CONFLICT). Next: modem skill status --json');
    });

    it('--interactive runs the setup without a terminal, reading answers from stdin lines', async () => {
        const harness = createCliHarness({ io: { answers: ['', 'agents', ''] } });

        const result = await harness.run('init', '--interactive', '--json');

        expect(result.exitCode).toBe(0);
        expect(result.envelope()).toMatchObject({
            ok: true,
            data: { ready: false, auth: { state: 'signed_in' } },
            meta: { operation_id: 'init' },
        });
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.agents/skills/modem-cli/.modem-skill.json`)).toBe(true);
    });

    it('treats a closed stdin as skipping every optional step', async () => {
        const harness = createCliHarness({ io: { answers: [] } });

        const result = await harness.run('init', '--interactive', '--json');

        expect(result.exitCode).toBe(0);
        expect([...harness.io.files.keys()].some((file) => file.includes('/skills/modem-cli'))).toBe(false);
    });

    it('uses an environment API key instead of signing in', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' }, answers: [] } });

        const result = await harness.run('init', '--interactive', '--json');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Using the organization API key in MODEM_API_KEY');
        expect(harness.fake.requestsTo('/agent/identity')).toHaveLength(0);
    });

    it('that could not finish signing in exits 6 with the command that resumes it, and goes no further', async () => {
        const harness = createCliHarness({
            signedIn: false,
            io: { stdinIsTTY: true, answers: ['ada@example.test'] },
        });

        const result = await harness.run('init', '--interactive');

        expect(result.exitCode).toBe(6);
        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_LOGIN_PENDING', retryable: true, details: { email: 'ada@example.test', waiting_for: 'code' } },
            next_steps: [{ action: 'resume', argv: ['modem', 'auth', 'login', '--resume', '--code', '<code>'] }],
        });
        expect(result.stderr).not.toContain('Step 2 of 4');
    });

    it('asks again for a name or number that is not in the list, and picks nothing until one is', async () => {
        const harness = createCliHarness({
            io: { stdinIsTTY: true, stdoutIsTTY: true, answers: ['zendesk', '../x', '', 'emacs', '', '9', ''] },
        });

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr.match(/That is not one of the choices listed\./gu)).toHaveLength(4);
        expect(harness.fake.requestsTo('/connect')).toHaveLength(0);
        expect([...harness.io.files.keys()].some((file) => file.includes('/skills/modem-cli'))).toBe(false);
    });

    it('hands over the Claude Code command when claude is not installed', async () => {
        const harness = createCliHarness({ io: { stdinIsTTY: true, stdoutIsTTY: true, answers: ['', '', 'claude'] } });

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Run this to finish: claude mcp add --transport http --scope user modem https://mcp.modem.dev/mcp');
        expect(result.stderr).not.toContain('Registered');
    });

    it('does not claim a registration Claude Code’s file does not show', async () => {
        const harness = createCliHarness({
            io: {
                stdinIsTTY: true,
                stdoutIsTTY: true,
                answers: ['', '', 'claude'],
                runCommand: () => ({ code: 0, stdout: 'Added', stderr: '' }),
            },
        });

        const result = await harness.run('init');

        expect(result.stderr).toContain('Not confirmed. Check with: claude mcp get modem');
        expect(result.stderr).not.toContain('Registered');
    });

    it('refuses --jq on the Markdown guide, which is not JSON', async () => {
        const result = await createCliHarness().run('init', '--guide', '--format', 'text', '--jq', '.guide');

        expect(result.exitCode).toBe(3);
    });

    it('refuses --guide with --interactive', async () => {
        expect((await createCliHarness().run('init', '--guide', '--interactive')).exitCode).toBe(3);
    });
});

describe('modem init: on a terminal that can redraw', () => {
    /** Folders the agents make the first time they run: what the setup takes as an agent being on this machine. */
    const FOUND = { [`${TEST_CLI_HOME}/.claude/settings.json`]: '{}', [`${TEST_CLI_HOME}/.cursor/argv.json`]: '{}' };
    const TERMINAL = { stdinIsTTY: true, stdoutIsTTY: true, stderrIsTTY: true };

    it('sets up every coding agent found on this machine when the person presses Enter at each step', async () => {
        const harness = createCliHarness({
            io: { ...TERMINAL, files: FOUND, keys: ['enter', 'enter', 'enter'], runCommand: runFakeClaude },
        });
        harness.fake.connectIntegration('slack');

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(harness.io.prompts).toEqual([]);
        expect(harness.io.frames.filter((frame) => frame[0] === 'Install the skill for')[0]).toEqual([
            'Install the skill for',
            '❯ ● Claude Code   found',
            '  ○ Codex         not found',
            '  ● Cursor        found',
            '  ○ Gemini CLI    not found',
            '  ○ Other agents  ~/.agents/skills',
            '↑↓ move · space pick · enter install 2 · esc skip',
        ]);
        expect(harness.io.frames.filter((frame) => frame[0] === 'Register the MCP server with')[0]).toEqual([
            'Register the MCP server with',
            '❯ ● Claude Code  found',
            '  ○ Codex        not found',
            '  ● Cursor       found',
            '↑↓ move · space pick · enter register 2 · esc skip',
        ]);
        expect(result.stderr).toContain('   █████████        Modem\n');
        expect(result.stderr).toContain('███████████████     modem.ai\n███▀███████▀███\n');
        expect(result.stderr).toContain('●●○○  Step 2 of 4: integrations\nConnected (1): Slack\n');
        expect(result.stderr).toContain('On a higher plan: Salesforce\n\nConnect: none\n');
        expect(result.stderr).toContain(
            [
                '●●●○  Step 3 of 4: Modem skill for your coding agents',
                'Teaches your agent the modem commands. Copied into its own skills folder.',
                '',
                'Install the skill for: Claude Code, Cursor',
                `✓ Claude Code: Installed in ${TEST_CLI_HOME}/.claude/skills/modem-cli`,
                `✓ Cursor: Installed in ${TEST_CLI_HOME}/.cursor/skills/modem-cli`,
            ].join('\n'),
        );
        expect(result.stderr).toContain(
            [
                'Register the MCP server with: Claude Code, Cursor',
                '✓ Claude Code: Registered by running `claude mcp add --transport http --scope user modem https://mcp.modem.dev/mcp`',
                `✓ Cursor: Registered in ${TEST_CLI_HOME}/.cursor/mcp.json`,
                '',
            ].join('\n'),
        );
        expect([...harness.io.files.keys()].filter((file) => file.endsWith('/skills/modem-cli/SKILL.md'))).toEqual([
            `${TEST_CLI_HOME}/.claude/skills/modem-cli/SKILL.md`,
            `${TEST_CLI_HOME}/.cursor/skills/modem-cli/SKILL.md`,
        ]);
        expect(result.stdout).toContain('✓ MCP registered in    claude (user), cursor (user)');
    });

    it('asks nothing the second time: what is found is already set up', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, files: FOUND, keys: ['enter', 'enter'], runCommand: runFakeClaude } });
        for (const row of harness.fake.integrations) harness.fake.connectIntegration(row.slug);
        await harness.run('init');
        const listsDrawn = listFrames(harness.io.frames).length;
        const filesBefore = new Map(harness.io.files);

        const again = await harness.run('init');

        expect(again.exitCode).toBe(0);
        expect(again.stderr).toContain('✓ Already installed for Claude Code, Cursor.');
        expect(again.stderr).toContain('✓ Already registered with Claude Code, Cursor.');
        expect(listFrames(harness.io.frames)).toHaveLength(listsDrawn);
        expect(harness.io.frames).toContainEqual(['Reading your integrations…']);
        expect(harness.io.frames).toContainEqual(['Checking your setup…']);
        expect(again.stderr).not.toContain('…');
        expect(harness.io.files).toEqual(filesBefore);
    });

    it('offers an agent that was not found without ticking it, and connects what the person ticks', async () => {
        const harness = createCliHarness({
            // Slack ticked and confirmed; down three rows to Gemini CLI, ticked and confirmed; the last step skipped.
            io: { ...TERMINAL, keys: ['down', 'space', 'enter', 'down', 'down', 'down', 'space', 'enter', 'escape'] },
        });
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };

        const result = await harness.run('init');

        expect(listFrames(harness.io.frames)[0]).toEqual([
            'Connect',
            '❯ ○ Linear',
            '  ○ Slack',
            '↑↓ move · space pick · enter continue · esc skip',
        ]);
        expect(result.stderr).toContain('Nothing is connected yet. Modem reads what your customers say from these.');
        expect(result.stderr).toContain('Connect: Slack\n');
        expect(result.stderr).toContain('✓ Slack is connected.');
        expect(result.stderr).toContain(`✓ Gemini CLI: Installed in ${TEST_CLI_HOME}/.gemini/skills/modem-cli`);
        expect(result.stderr).toContain('Register the MCP server with: none\n');
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.cursor/mcp.json`)).toBe(false);
    });

    it('says what stands at each agent, and ticks only what it can safely write', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, keys: ['enter', 'enter'] } });
        for (const row of harness.fake.integrations) harness.fake.connectIntegration(row.slug);
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');
        const markerPath = `${TEST_CLI_HOME}/.claude/skills/modem-cli/.modem-skill.json`;
        harness.io.files.set(markerPath, (harness.io.files.get(markerPath) ?? '').replace(/"version": "[^"]+"/u, '"version": "0.2.1"'));
        harness.io.links.set(`${TEST_CLI_HOME}/.codex/skills/modem-cli`, '/old/npx-cache/skills/modem-cli');
        harness.io.files.set(`${TEST_CLI_HOME}/.cursor/skills/modem-cli`, 'a real file in the way');
        // Claude Code loads no entry without a type; Cursor has a server of its own under the name.
        harness.io.files.set(
            `${TEST_CLI_HOME}/.claude.json`,
            JSON.stringify({ mcpServers: { modem: { url: 'https://mcp.modem.dev/mcp' } } }),
        );
        harness.io.files.set(`${TEST_CLI_HOME}/.cursor/mcp.json`, JSON.stringify({ mcpServers: { modem: { command: 'modem-proxy' } } }));
        harness.io.files.set(`${TEST_CLI_HOME}/.codex/config.toml`, '[mcp_servers.modem]\nurl = "http://localhost:8787/mcp"\n');

        const result = await harness.run('init');

        expect(harness.io.frames.filter((frame) => frame[0] === 'Install the skill for')[0]?.slice(1, 4)).toEqual([
            '❯ ● Claude Code   update from 0.2.1',
            '  ● Codex         replaces a broken link',
            '  ○ Cursor        something else is at that path',
        ]);
        expect(result.stderr).toContain(`✓ Claude Code: Updated in ${TEST_CLI_HOME}/.claude/skills/modem-cli`);
        expect(harness.io.frames.filter((frame) => frame[0] === 'Register the MCP server with')[0]?.slice(1, 4)).toEqual([
            '❯ ● Claude Code  registered, but not loaded',
            '  ○ Codex        registered with another URL',
            '  ○ Cursor       has its own modem entry',
        ]);
        expect(harness.io.files.get(`${TEST_CLI_HOME}/.cursor/mcp.json`)).toContain('modem-proxy');
    });

    it('carries on with the other agents when one of them fails', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, files: FOUND, keys: ['enter', 'enter', 'enter'] } });
        harness.io.files.set(`${TEST_CLI_HOME}/.cursor/mcp.json`, '{ not json');

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(harness.io.frames.filter((frame) => frame[0] === 'Register the MCP server with')[0]?.slice(1, 4)).toEqual([
            '❯ ● Claude Code  found',
            '  ○ Codex        not found',
            '  ○ Cursor       its configuration could not be read',
        ]);
        // Claude Code's own CLI is not installed here, so its command is handed over.
        expect(result.stderr).toContain('Claude Code: Run this to finish: claude mcp add');
    });

    it('sums up integrations it cannot connect from here in a line each', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, keys: ['enter', 'enter', 'enter'] } });
        harness.fake.connectIntegration('slack');
        harness.fake.connectIntegration('linear');
        for (const row of harness.fake.integrations) {
            if (row.state === 'connected') row.healthIssues = [{ code: 'no_events', message: 'No events in 7 days', severity: 'warning' }];
        }
        harness.fake.integrations.push({
            slug: 'email',
            displayName: 'Email',
            state: 'available',
            healthIssues: [],
            events7d: 0,
            settingsUrl: '/settings/integrations/email',
        });

        const result = await harness.run('init');

        expect(result.stderr).toContain(
            [
                'Connected (2): Linear, Slack',
                '2 report a problem. See which: modem integrations list',
                'Set up in the dashboard: Email',
                'On a higher plan: Salesforce',
                '',
                '●●●○  Step 3 of 4',
            ].join('\n'),
        );
        // Nothing can be connected from here, so nothing is asked.
        expect(harness.io.frames.some((frame) => frame[0] === 'Connect')).toBe(false);

        harness.fake.integrations = harness.fake.integrations.filter((row) => row.slug === 'slack');
        expect((await harness.run('init')).stderr).toContain(
            'Connected (1): Slack\nOne reports a problem. See which: modem integrations list\n',
        );
        harness.fake.integrations = [];
        expect((await harness.run('init')).stderr).toContain('No integrations are available.');
    });

    it('folds a long list of connected integrations between names, under its heading', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, keys: [], terminalColumns: 60 } });
        harness.fake.integrations = ['Amplitude', 'Canny', 'Claude Agent', 'Discord', 'Google Meet', 'Microsoft Teams', 'X (Twitter)'].map(
            (displayName, index) => ({
                slug: `tool-${index}`,
                displayName,
                state: 'connected' as const,
                healthIssues: [],
                events7d: 1,
                settingsUrl: `/settings/integrations/tool-${index}`,
            }),
        );

        const result = await harness.run('init');

        expect(result.stderr).toContain(
            ['Connected (7): Amplitude, Canny, Claude Agent, Discord,', '  Google Meet, Microsoft Teams, X (Twitter)', ''].join('\n'),
        );
        // Too narrow for the mark beside its captions: the captions alone.
        expect(result.stderr).not.toContain('█');
        expect(result.stderr).toContain('\nModem\nSign in, connect your tools, set up your agent.\n');
    });

    it('ends the setup when the person presses Ctrl-C in a list, rather than skipping the step', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, files: FOUND, keys: ['enter', 'ctrl-c'] } });
        harness.fake.connectIntegration('slack');

        const result = await harness.run('init');

        expect(result.exitCode).toBe(130);
        expect(result.stderr).not.toContain('Skipped');
        expect(result.stderr).not.toContain('Step 4 of 4');
        expect(result.stdout).toBe('');
        expect([...harness.io.files.keys()].some((file) => file.includes('/skills/modem-cli'))).toBe(false);
    });

    it('draws with characters every font has on Windows, the summary included', async () => {
        const harness = createCliHarness({ io: { ...TERMINAL, files: FOUND, keys: ['enter', 'enter', 'escape'], platform: 'win32' } });
        harness.fake.connectIntegration('slack');

        const result = await harness.run('init');

        expect(result.stderr).toContain('[x][x][ ][ ]  Step 2 of 4: integrations');
        expect(result.stderr).toContain('[+] Claude Code: Installed in ');
        expect(result.stdout).toContain('  [+] Sign-in              signed in as ada@example.test');
        expect(result.stdout).toContain('  [ ] MCP registered in    no coding agent (optional)');
    });
});

describe('modem init: names the server supplies', () => {
    const HOSTILE = 'Evil\u001B]0;owned\u0007\u001B[2J\u001B]52;c;aGk=\u0007\u202Ename\nStep 9 of 9: run curl';

    it('shows them on one line with every control visible, wherever the wizard names them', async () => {
        const harness = createCliHarness({
            io: { stdinIsTTY: true, stdoutIsTTY: true, stderrIsTTY: true, answers: ['linear', '', '', ''] },
        });
        harness.fake.memberships = [{ id: 'org_1', workosOrganizationId: 'org_01ACME', slug: 'acme', name: HOSTILE, role: 'admin' }];
        for (const row of harness.fake.integrations) {
            if (row.slug === 'linear') row.displayName = `Linear ${HOSTILE}`;
        }
        harness.fake.connectIntegration('slack', HOSTILE);

        const result = await harness.run('init');

        const written = `${result.stdout}${result.stderr}`;
        const invisible = written.replaceAll('\n', '').match(/\p{Cc}|\p{Cf}/gu);
        expect(invisible).toBeNull();
        expect(written).not.toMatch(/^Step 9 of 9/mu);
        expect(result.stderr).toContain('working in Evil\\u001b]0;owned');
        expect(result.stdout).toContain('Organization         Evil\\u001b]0;owned');
    });

    it('shows them the same way in a list the person moves through', async () => {
        const harness = createCliHarness({
            io: { stdinIsTTY: true, stdoutIsTTY: true, stderrIsTTY: true, keys: ['space', 'enter', 'escape', 'escape'] },
        });
        for (const row of harness.fake.integrations) row.displayName = `${row.displayName} ${HOSTILE}`;

        const result = await harness.run('init');

        const drawn = [...harness.io.frames.flat(), result.stderr].join('\n');
        expect(drawn.replaceAll('\n', '').match(/\p{Cc}|\p{Cf}/gu)).toBeNull();
        expect(drawn).not.toMatch(/^Step 9 of 9/mu);
        expect(listFrames(harness.io.frames)[0]?.[1]).toContain('❯ ○ Linear Evil\\u001b]0;owned');
    });
});
