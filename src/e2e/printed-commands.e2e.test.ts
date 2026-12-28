import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createCliWorld, type CliProcessResult, type CliWorld } from './cli-process.ts';

/**
 * "Run it as printed": every command a result names is taken verbatim from the output and executed in a
 * clean environment (no MODEM_PROFILE, no endpoint variables). It must act on the profile the first command
 * ran under, which only happens when the printed command names that profile.
 */

const PROFILE = 'staging';
const argvSchema = z.array(z.string());
const nextStepsSchema = z.array(z.object({ step: z.string(), argv: argvSchema.optional() }));
const storedCredentialSchema = z.object({ person: z.object({ workos_organization_id: z.string() }) });

let world: CliWorld;
beforeEach(async () => {
    world = await createCliWorld();
    world.server.fake.memberships.push({
        id: 'org_2',
        workosOrganizationId: 'org_01GLOBEX',
        slug: 'globex',
        name: 'Globex',
        role: 'member',
    });
    const { origin } = world.server;
    const added = await world.run(
        ['profile', 'add', PROFILE, '--app-url', origin, '--api-url', `${origin}/v1`, '--mcp-url', `${origin}/mcp`],
        { withoutServerEnvironment: true },
    );
    if (added.exitCode !== 0) throw new Error(`modem profile add failed:\n${added.stderr}${added.stdout}`);
});
afterEach(async () => {
    await world.close();
});

/**
 * Executes a printed command exactly as printed, in a clean environment. A command that does not name the
 * profile is never started: it would run in the default profile, which addresses production.
 */
async function runAsPrinted(argv: readonly string[]): Promise<CliProcessResult> {
    expect(argv.slice(0, 3)).toEqual(['modem', '--profile', PROFILE]);
    return world.run(argv.slice(1), { withoutServerEnvironment: true });
}

/** The commands a text result shows, each from `modem` to the end of its line. */
function printedCommandLines(text: string): string[][] {
    return [...text.matchAll(/\bmodem .*$/gmu)].map((match) => match[0].trim().split(/\s+/u));
}

/** The WorkOS organization the profile's stored sign-in is for. */
async function storedOrganization(): Promise<string> {
    const file = path.join(world.home, '.modem', 'profiles', PROFILE, 'credentials.json');
    return storedCredentialSchema.parse(JSON.parse(await readFile(file, 'utf8'))).person.workos_organization_id;
}

/**
 * Fills in the code a printed resume command leaves as `<code>`: the one part an agent supplies, read back
 * from the person. Everything else runs exactly as printed. A text line carries it shell-quoted.
 */
function withCode(argv: readonly string[], code: string): string[] {
    expect(argv.filter((part) => part === '<code>' || part === "'<code>'")).toHaveLength(1);
    return argv.map((part) => (part === '<code>' || part === "'<code>'" ? code : part));
}

async function expectDefaultProfileUntouched(): Promise<void> {
    await expect(stat(path.join(world.home, '.modem', 'credentials.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(path.join(world.home, '.modem', 'pending-login.json'))).rejects.toMatchObject({ code: 'ENOENT' });
}

describe.each([
    ['--profile', { argv: ['--profile', PROFILE], env: {} }],
    ['MODEM_PROFILE', { argv: [], env: { MODEM_PROFILE: PROFILE } }],
])('running printed commands as printed, profile selected by %s', (_source, selection) => {
    /** The first command of each step: the only one that is told the profile by flag or environment. */
    const runSelected = (...argv: string[]): Promise<CliProcessResult> =>
        world.run([...selection.argv, ...argv], { env: selection.env, withoutServerEnvironment: true });

    it('JSON: sign-in resume, a failure next step, integration check and status next steps', async () => {
        const { fake } = world.server;

        // Sign-in: the printed resume command, with the code filled in, finishes the sign-in in the profile, in the organization picked on the claim page.
        const started = await runSelected('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        expect(started.exitCode).toBe(0);
        const resumed = await runAsPrinted(withCode(argvSchema.parse(started.data().resume_argv), fake.approveClaim('globex')));
        expect(resumed.exitCode).toBe(0);
        expect((await stat(path.join(world.home, '.modem', 'profiles', PROFILE, 'credentials.json'))).mode & 0o777).toBe(0o600);
        expect(await storedOrganization()).toBe('org_01GLOBEX');

        // A failure's next step: the person leaves Globex, and the printed sign-in puts the profile back to work.
        fake.memberships = fake.memberships.filter((membership) => membership.slug !== 'globex');
        const refused = await runSelected('integrations', 'list');
        expect(refused.exitCode).toBe(2);
        // The printed sign-in reuses the stored email, prints a new link, and waits for the code (exit 6).
        const signingInAgain = await runAsPrinted(refused.envelope().next_steps?.[0]?.argv ?? []);
        expect(signingInAgain.exitCode).toBe(6);
        const resumeAgain = signingInAgain.envelope().next_steps?.[0]?.argv ?? [];
        const signedInAgain = await runAsPrinted(withCode(resumeAgain, fake.approveClaim('acme')));
        expect(signedInAgain.exitCode).toBe(0);
        expect(await storedOrganization()).toBe('org_01ACME');

        // Integration connect: the printed check reports the connection, with the profile's sign-in.
        const link = await runSelected('integrations', 'connect', 'slack', '--no-wait');
        expect(link.data()).toMatchObject({ status: 'pending' });
        fake.connectIntegration('slack');
        const requestsBefore = fake.requestsTo('/v1/integrations').length;
        const checked = await runAsPrinted(argvSchema.parse(link.data().resume_argv));
        expect(checked.exitCode).toBe(0);
        expect(checked.data()).toMatchObject({ status: 'connected' });
        expect(fake.requestsTo('/v1/integrations').length).toBeGreaterThan(requestsBefore);

        // Status: every next step it names runs in the profile.
        const status = await runSelected('status');
        expect(status.data()).toMatchObject({ profile: PROFILE, auth: { state: 'signed_in' }, organization: { slug: 'acme' } });
        const steps = nextStepsSchema.parse(status.data().next_steps).flatMap((step) => (step.argv === undefined ? [] : [step.argv]));
        expect(steps.length).toBeGreaterThan(0);
        for (const argv of steps) expect((await runAsPrinted(argv)).exitCode).toBe(0);

        await expectDefaultProfileUntouched();
    });

    it('text: the lines a person would copy do the same', async () => {
        const { fake } = world.server;

        const started = await runSelected('auth', 'login', '--email', 'ada@example.test', '--no-wait', '--format', 'text');
        const [resume] = printedCommandLines(started.stdout);
        expect(started.stdout).toContain(`template: modem --profile ${PROFILE} auth login --resume --code '<code>'`);
        const resumed = await runAsPrinted([...withCode(resume ?? [], fake.approveClaim()), '--format', 'text']);
        expect(resumed.exitCode).toBe(0);

        // The sign-in result names the command that changes organization; it signs in again in the profile.
        const switches = printedCommandLines(resumed.stdout).filter((argv) => argv.includes('switch'));
        expect(switches).toEqual([['modem', '--profile', PROFILE, 'org', 'switch']]);
        const switching = await runAsPrinted([...(switches[0] ?? []), '--format', 'text']);
        expect(switching.exitCode).toBe(6);
        const [resumeSwitch] = printedCommandLines(switching.stderr).filter((argv) => argv.includes('--resume'));
        expect((await runAsPrinted([...withCode(resumeSwitch ?? [], fake.approveClaim('globex')), '--format', 'text'])).exitCode).toBe(0);
        expect(await storedOrganization()).toBe('org_01GLOBEX');

        // A failure on a terminal: the `next:` line.
        const signedOutElsewhere = await runSelected('auth', 'login', '--resume', '--format', 'text');
        expect(signedOutElsewhere.exitCode).toBe(3);
        expect(printedCommandLines(signedOutElsewhere.stderr)).toContainEqual([
            'modem',
            '--profile',
            PROFILE,
            'auth',
            'login',
            '--no-wait',
        ]);

        const link = await runSelected('integrations', 'connect', 'slack', '--no-wait', '--format', 'text');
        fake.connectIntegration('slack');
        const [check] = printedCommandLines(link.stdout);
        const checked = await runAsPrinted(check ?? []);
        expect(checked.exitCode).toBe(0);
        expect(checked.data()).toMatchObject({ status: 'connected' });

        const status = await runSelected('status', '--format', 'text');
        expect(status.stdout).toContain(`Profile: ${PROFILE}`);
        const next = printedCommandLines(status.stdout);
        expect(next.length).toBeGreaterThan(0);
        for (const argv of next) expect((await runAsPrinted(argv)).exitCode).toBe(0);

        await expectDefaultProfileUntouched();
    });
});

describe('a sign-in started in one profile and resumed in another', () => {
    it('fails by naming the profile, and the command it prints finishes the sign-in', async () => {
        await world.run(['--profile', PROFILE, 'auth', 'login', '--email', 'ada@example.test', '--no-wait'], {
            withoutServerEnvironment: true,
        });
        const code = world.server.fake.approveClaim();

        // The mistake this guards against: resuming without the profile. Nothing is pending in the default
        // profile, so this fails locally before any request.
        const wrong = await world.run(['auth', 'login', '--resume', '--code', code], { withoutServerEnvironment: true });

        expect(wrong.exitCode).toBe(3);
        expect(wrong.envelope().error).toMatchObject({
            code: 'CLI_LOGIN_RESUME_OTHER_PROFILE',
            details: { profile: 'default', pending_profile: PROFILE },
        });
        const resumed = await runAsPrinted(withCode(wrong.envelope().next_steps?.[0]?.argv ?? [], code));
        expect(resumed.exitCode).toBe(0);
        expect(world.server.fake.requestsTo('/agent/identity/claim/complete').length).toBeGreaterThan(0);
    });
});
