import { createCliHarness } from '../testing/cli-harness.ts';

const GLOBEX = { id: 'org_2', workosOrganizationId: 'org_01GLOBEX', slug: 'globex', name: 'Globex', role: 'member' };

describe('modem org switch', () => {
    it('signs in again, and once the person picks another organization on the claim page every later command acts in it', async () => {
        const harness = createCliHarness({ io: { stdinIsTTY: true, answers: ['BCDF-GHJK'] } });
        harness.fake.memberships.push(GLOBEX);
        harness.fake.onRequest = (request) => {
            // The person picks Globex on the claim page and approves before typing the code it shows.
            if (request.path === '/agent/identity/claim/complete') harness.fake.approveClaim('globex');
        };

        const switched = await harness.run('org', 'switch');

        expect(switched.exitCode).toBe(0);
        expect(switched.envelope().meta).toMatchObject({ operation_id: 'org.switch' });
        expect(switched.data()).toMatchObject({
            status: 'signed_in',
            already_signed_in: false,
            organization: { id: 'org_2', slug: 'globex' },
            role: 'member',
        });
        expect(switched.stderr).toMatch(/https:\/\/app\.modem\.dev\/cli\/agent-claim\?token=cat_attempt_\d+/u);
        // The stored email is reused, and the registration it replaced is revoked.
        expect(harness.fake.currentClaim?.email).toBe('ada@example.test');
        expect(harness.fake.revokedSessions).toHaveLength(1);
        expect(harness.storedCredential()).toMatchObject({ person: { workos_organization_id: 'org_01GLOBEX' } });
        expect((await harness.run('integrations', 'list')).exitCode).toBe(0);
        expect((await harness.run('auth', 'status')).data()).toMatchObject({ organization: { slug: 'globex' } });
    });

    it('keeps the current sign-in until the new one is approved', async () => {
        const harness = createCliHarness();
        const before = harness.storedCredential();

        const started = await harness.run('org', 'switch', '--no-wait');

        expect(started.data()).toMatchObject({
            status: 'pending',
            resume_argv: ['modem', 'auth', 'login', '--resume', '--code', '<code>'],
        });
        expect(harness.storedCredential()).toEqual(before);
        expect((await harness.run('auth', 'status')).data()).toMatchObject({ organization: { slug: 'acme' } });
    });

    it('takes no organization argument: the choice is made in the browser', async () => {
        const harness = createCliHarness();

        const result = await harness.run('org', 'switch', 'globex');

        expect(result.exitCode).toBe(3);
        expect(harness.fake.requests).toHaveLength(0);
    });

    it('explains that an API key is bound to its organization', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });

        const result = await harness.run('org', 'switch');

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe('CLI_ORGANIZATION_FIXED');
        expect(harness.fake.requests).toHaveLength(0);
    });

    it('no longer offers `org list`: the organizations are listed in the browser', async () => {
        const result = await createCliHarness().run('org', 'list');

        expect(result.exitCode).toBe(3);
    });
});
