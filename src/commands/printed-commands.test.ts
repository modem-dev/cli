import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { cliProtocolValueSchema, type CliProtocolValue } from '../output/cli-output.ts';
import { createCliHarness, type CliHarness } from '../testing/cli-harness.ts';

/**
 * A sweep over what a person reads on a terminal under `--profile staging`: every line that names a
 * `modem <command>` must name the profile too, or be on the short list of lines that are not instructions.
 */

const COMMAND_NAMES = ['auth', 'org', 'integrations', 'init', 'status', 'mcp', 'ask', 'profile', 'skill', 'api', 'commands'];
const UNPINNED_COMMAND_PATTERN = new RegExp(`\\bmodem (?:${COMMAND_NAMES.join('|')})\\b`, 'u');
/** Lines that name a command without being an instruction to run it. */
const NOT_INSTRUCTIONS: readonly RegExp[] = [
    // commander's synopsis of the command whose help this is.
    /^Usage: modem /u,
];

const GLOBEX = { id: 'org_2', workosOrganizationId: 'org_01GLOBEX', slug: 'globex', name: 'Globex', role: 'member' };

function createTerminalHarness(): CliHarness {
    const harness = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true, stderrIsTTY: true } });
    harness.fake.memberships.push(GLOBEX);
    return harness;
}

describe('text output under a profile selected by flag', () => {
    it('names the profile in every command it tells the person to run', async () => {
        const harness = createTerminalHarness();
        await harness.run('profile', 'add', 'staging');
        const output: string[] = [];
        const run = async (...argv: string[]): Promise<void> => {
            const result = await harness.run('--profile', 'staging', ...argv);
            output.push(...`${result.stdout}\n${result.stderr}`.split('\n').map((line) => `[${argv.join(' ')}] ${line}`));
        };

        for (const help of [
            [],
            ['auth'],
            ['auth', 'login'],
            ['org'],
            ['integrations', 'connect'],
            ['mcp'],
            ['mcp', 'install'],
            ['mcp', 'call'],
        ]) {
            await run(...help, '--help');
        }
        for (const help of [['ask'], ['profile'], ['init'], ['api'], ['skill'], ['status'], ['commands']]) await run(...help, '--help');
        await run('init');
        await run('status');
        await run('integrations', 'list');
        await run('auth', 'login', '--resume');
        // A sign-in for no organization, then one for an organization the person later leaves.
        await run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await run('auth', 'login', '--resume', '--code', harness.fake.approveClaim(null));
        await run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await run('auth', 'login', '--resume', '--code', harness.fake.approveClaim('globex'));
        harness.fake.memberships = harness.fake.memberships.filter((membership) => membership.slug !== 'globex');
        await run('integrations', 'list');
        await run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await run('auth', 'login', '--resume', '--code', harness.fake.approveClaim());
        await run('auth', 'status');
        await run('integrations', 'list');
        await run('mcp', 'tools');
        await run('org', 'switch', '--no-wait');
        await run('integrations', 'list');
        await run('integrations', 'connect', 'slack', '--no-wait');
        await run('status');
        await run('mcp', 'install', '--host', 'claude', '--scope', 'user', '--print');
        await run('ask', 'What changed?', '--no-wait');
        await run('profile', 'remove', 'staging');
        await run('profile', 'show', 'nowhere');
        await run('auth', 'logout');
        await run('status');

        const unpinned = output.filter((line) => {
            const text = line.slice(line.indexOf('] ') + 2);
            return UNPINNED_COMMAND_PATTERN.test(text) && !NOT_INSTRUCTIONS.some((pattern) => pattern.test(text));
        });
        expect(unpinned).toEqual([]);
        // The sweep saw real instructions, not an empty transcript.
        expect(output.filter((line) => line.includes('modem --profile staging ')).length).toBeGreaterThan(40);
    });
});

describe('JSON output under a profile selected by flag', () => {
    interface CollectedStrings {
        readonly text: string[];
        readonly argv: string[][];
    }
    const argvSchema = z.array(z.string()).min(1);
    const arraySchema = z.array(cliProtocolValueSchema);
    const objectSchema = z.record(z.string(), cliProtocolValueSchema);

    /** Every string in an envelope, and every array of strings, at any depth. */
    function collectStrings(value: CliProtocolValue | undefined, found: CollectedStrings): void {
        const text = z.string().safeParse(value);
        if (text.success) found.text.push(text.data);
        const argv = argvSchema.safeParse(value);
        if (argv.success) found.argv.push(argv.data);
        const entries = arraySchema.safeParse(value).data ?? Object.values(objectSchema.safeParse(value).data ?? {});
        for (const entry of entries) collectStrings(entry, found);
    }

    it('names the profile in every command a message or a field carries, not only in argv', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'staging');
        const strings: CollectedStrings = { text: [], argv: [] };
        const run = async (...argv: string[]): Promise<void> => {
            const result = await harness.run('--profile', 'staging', ...argv, '--json');
            collectStrings(cliProtocolValueSchema.parse(JSON.parse(result.stdout)), strings);
        };

        await run('status');
        await run('auth', 'status');
        await run('integrations', 'list');
        // A sign-in for no organization, then one for an organization the person later leaves.
        await run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await run('auth', 'login', '--resume', '--code', harness.fake.approveClaim(null));
        await run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await run('auth', 'login', '--resume', '--code', harness.fake.approveClaim());
        await run('auth', 'status');
        harness.fake.memberships = [];
        await run('integrations', 'list');
        await run('status');
        await run('org', 'switch', '--no-wait');
        await run('mcp', 'install', '--host', 'cursor');
        await run('describe', 'nowhere', 'nothing');

        const unpinnedProse = strings.text.filter((text) => /`modem (?!--profile staging )/u.test(text));
        const unpinnedArgv = strings.argv.filter((argv) => argv[0] === 'modem' && argv[1] !== '--profile');
        expect(unpinnedProse).toEqual([]);
        expect(unpinnedArgv).toEqual([]);
        // The sweep saw real commands, including the signed-out status message that once escaped it.
        expect(strings.text).toContain('No Modem credential is stored; run `modem --profile staging auth login`');
        expect(strings.argv.length).toBeGreaterThan(10);
    });
});

describe('commands a result names, by how the profile was selected', () => {
    const PINNED_RESUME = ['modem', '--profile', 'staging', 'auth', 'login', '--resume', '--code', '<code>'];

    it('pins the JSON result and the text a terminal shows to the same command', async () => {
        const json = createCliHarness({ signedIn: false });
        const text = createTerminalHarness();
        await json.run('profile', 'add', 'staging');
        await text.run('profile', 'add', 'staging');

        const asJson = await json.run('--profile', 'staging', 'auth', 'login', '--email', 'ada@example.test', '--no-wait');
        const asText = await text.run('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--profile=staging');

        expect(asJson.data()).toMatchObject({ status: 'pending', resume_argv: PINNED_RESUME });
        expect(asText.stdout).toContain("template: modem --profile staging auth login --resume --code '<code>'\n");
    });

    it('pins when MODEM_PROFILE selected the profile', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_PROFILE: 'staging' } } });
        await harness.run('--profile', 'default', 'profile', 'add', 'staging');

        const started = await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        const status = await harness.run('status');

        expect(started.data()).toMatchObject({ resume_argv: PINNED_RESUME });
        expect(status.data()).toMatchObject({
            profile: 'staging',
            next_steps: expect.arrayContaining([expect.objectContaining({ argv: ['modem', '--profile', 'staging', 'auth', 'login'] })]),
        });
    });

    it('adds nothing when `modem profile use` selected it, or for the default profile', async () => {
        const harness = createCliHarness({ signedIn: false });
        const bare = ['modem', 'auth', 'login', '--resume', '--code', '<code>'];

        expect((await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait')).data()).toMatchObject({
            resume_argv: bare,
        });
        await harness.run('profile', 'add', 'staging', '--use');

        expect((await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait')).data()).toMatchObject({
            resume_argv: bare,
        });
        expect(harness.io.files.has(`${TEST_CLI_HOME}/.modem/profiles/staging/pending-login.json`)).toBe(true);
    });

    it('pins the failure envelope: its next step and the command its message names', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'staging');

        const result = await harness.run('--profile', 'staging', 'integrations', 'list');

        expect(result.exitCode).toBe(2);
        expect(result.envelope()).toMatchObject({
            error: { message: 'No Modem credential is stored; run `modem --profile staging auth login`' },
            next_steps: [{ action: 'authenticate', argv: ['modem', '--profile', 'staging', 'auth', 'login'] }],
        });
    });

    it('pins the command that changes organization in a finished sign-in', async () => {
        const harness = createTerminalHarness();
        await harness.run('profile', 'add', 'staging');
        await harness.run('--profile', 'staging', 'auth', 'login', '--email', 'ada@example.test', '--no-wait');
        const text = await harness.run('--profile', 'staging', 'auth', 'login', '--resume', '--code', harness.fake.approveClaim());

        expect(text.stdout).toContain('To work in another organization, run: modem --profile staging org switch\n');
    });

    it('pins the sign-in that replaces an API key file left in a profile by CLI 0.2.x', async () => {
        const harness = createCliHarness({
            signedIn: false,
            io: {
                files: { [`${TEST_CLI_HOME}/.modem/profiles/staging/credentials.json`]: JSON.stringify({ api_key: 'modem_fake_ci_key' }) },
            },
        });
        await harness.run('profile', 'add', 'staging');

        const result = await harness.run('--profile', 'staging', 'integrations', 'list');

        expect(result.envelope()).toMatchObject({
            error: { code: 'CLI_AUTH_REQUIRED', message: expect.stringContaining('run `modem --profile staging auth login`') },
            next_steps: [{ action: 'authenticate', argv: ['modem', '--profile', 'staging', 'auth', 'login'] }],
        });
    });
});

describe('modem auth login --resume in the wrong profile', () => {
    it('names the profile that holds the pending sign-in and gives the command that resumes it', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'staging');
        await harness.run('--profile', 'staging', 'auth', 'login', '--email', 'ada@example.test', '--no-wait');

        const result = await harness.run('auth', 'login', '--resume');

        expect(result.exitCode).toBe(3);
        expect(result.envelope()).toMatchObject({
            error: {
                code: 'CLI_LOGIN_RESUME_OTHER_PROFILE',
                message:
                    'No Modem sign-in is in progress in profile default, but one is in profile staging; resume it with `modem --profile staging auth login --resume --code <code>`',
                details: { profile: 'default', pending_profile: 'staging' },
            },
            next_steps: [{ action: 'resume', argv: ['modem', '--profile', 'staging', 'auth', 'login', '--resume', '--code', '<code>'] }],
        });
        // The command it gives works.
        expect(
            (await harness.run('--profile', 'staging', 'auth', 'login', '--resume', '--code', harness.fake.approveClaim())).exitCode,
        ).toBe(0);
    });

    it('points from a named profile back at the default profile, and keeps the plain error when nothing is pending anywhere', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('profile', 'add', 'staging');

        const nowhere = await harness.run('--profile', 'staging', 'auth', 'login', '--resume');
        await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        const elsewhere = await harness.run('--profile', 'staging', 'auth', 'login', '--resume');

        expect(nowhere.envelope().error?.code).toBe('CLI_LOGIN_RESUME_UNKNOWN');
        expect(nowhere.envelope().next_steps).toEqual([
            { action: 'authenticate', argv: ['modem', '--profile', 'staging', 'auth', 'login', '--no-wait'] },
        ]);
        expect(elsewhere.envelope()).toMatchObject({
            error: { code: 'CLI_LOGIN_RESUME_OTHER_PROFILE', details: { profile: 'staging', pending_profile: 'default' } },
            next_steps: [{ action: 'resume', argv: ['modem', '--profile', 'default', 'auth', 'login', '--resume', '--code', '<code>'] }],
        });
    });
});
