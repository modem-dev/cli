import { readFileSync } from 'node:fs';
import path from 'node:path';
import { TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { AGENT_SETUP_GUIDE } from '../onboarding/agent-guide.ts';
import { MODEM_CLI_SKILL_PATH } from '../package-assets.ts';
import { createModemCliCommand } from '../program.ts';
import { createCliHarness } from '../testing/cli-harness.ts';
import { runFakeClaude } from '../testing/fake-claude.ts';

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
            'Registered by running `claude mcp add --transport http --scope user modem https://mcp.modem.dev/mcp` (URL only; no credential written).',
        );
        expect(harness.io.commands.filter((call) => call.command === 'claude').map((call) => call.args.slice(0, 2))).toEqual([
            ['mcp', 'add'],
        ]);
    });

    it('walks a new person from sign-in to a connected integration, skill and MCP registration', async () => {
        const harness = createCliHarness({
            signedIn: false,
            io: { stdinIsTTY: true, stdoutIsTTY: true, answers: ['ada@example.test', 'BCDF-GHJK', 'slack', '', 'claude', 'cursor'] },
        });
        harness.fake.autoApproveClaims = true;
        // Reads: the wizard's table, the connect lookup, then one poll.
        harness.fake.connectAfterListReads = { slug: 'slack', reads: 3 };

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('Step 1 of 4: sign in');
        expect(result.stderr).toMatch(/https:\/\/app\.modem\.dev\/cli\/agent-claim\?token=cat_attempt_\d+/u);
        expect(result.stderr).toContain('Signed in as ada@example.test, working in Acme (acme). To work in another, run: modem org switch');
        expect(result.stderr).toContain('Step 4 of 4: Modem MCP server');
        expect(result.stderr).toContain('https://app.modem.dev/connect/slack');
        expect(result.stderr).toContain('Slack is connected.');
        expect(result.stderr).toContain(`Installed: ${TEST_CLI_HOME}/.claude/skills/modem-cli`);
        expect(result.stderr).toContain(`Registered in ${TEST_CLI_HOME}/.cursor/mcp.json (URL only; no credential written).`);
        expect(harness.io.prompts).toEqual([
            'Email you sign in to Modem with: ',
            'Code shown on the page: ',
            'Connect which integration? [slug, Enter to continue] ',
            'Connect which integration? [slug, Enter to continue] ',
            'Install the skill for which agent? [agents/claude/codex/cursor/gemini, Enter to skip] ',
            'Register the MCP server with which agent? [claude/cursor/codex, Enter to skip] ',
        ]);
        // stdout carries only the end-of-setup summary.
        expect(result.stdout).toContain('Modem is set up.');
        expect(result.stdout).toContain('[x] Integrations: slack');
        expect(result.stdout).toContain('[x] Skill installed for: claude (user)');
        expect(result.stdout).toContain('[x] MCP registered in: cursor (user)');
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
        expect(result.stdout).toContain('[x] Organization: Globex (globex)');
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

    it('asks again for an integration that is not listed, and moves on from an unknown agent', async () => {
        const harness = createCliHarness({
            io: { stdinIsTTY: true, stdoutIsTTY: true, answers: ['zendesk', '../x', '', 'emacs', 'vim'] },
        });

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stderr.match(/That is not one of the integrations listed\./gu)).toHaveLength(2);
        expect(result.stderr.match(/Not a known agent; skipped\./gu)).toHaveLength(2);
        expect(harness.fake.requestsTo('/connect')).toHaveLength(0);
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
        expect(result.stdout).toContain('Organization: Evil\\u001b]0;owned');
    });
});
