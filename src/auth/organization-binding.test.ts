import { createTestCliIo, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { resolveCliSession } from './cli-session.ts';
import { assertExpectedOrganizationId, readSignedInIdentity, resolveCredentialOrganization } from './organization-binding.ts';
import { createSignedInTestState, createTestClock, jsonResponse, withTestTokenEndpoint } from './test-person-session.ts';

describe('organization binding', () => {
    it('resolves immutable organization identity with the active credential', async () => {
        let authorization: string | null = null;
        const io = createTestCliIo({ env: { HOME: TEST_CLI_HOME, MODEM_API_KEY: 'modem_secret' } });
        const session = await resolveCliSession({
            io,
            fetchImplementation: async (_input, init) => {
                authorization = new Headers(init?.headers).get('Authorization');
                return Response.json({ organization: { id: 'org-1', name: 'Acme', slug: 'acme' } });
            },
        });

        const identity = await resolveCredentialOrganization(session);

        expect(identity.organization.id).toBe('org-1');
        expect(authorization).toBe('Bearer modem_secret');
    });

    it('reads who a person is signed in as, their organization and role', async () => {
        const io = createTestCliIo(createSignedInTestState());
        const session = await resolveCliSession({
            io,
            clock: createTestClock(),
            fetchImplementation: withTestTokenEndpoint(async () =>
                jsonResponse({
                    organization: { id: 'org_1', name: 'Acme', slug: 'acme' },
                    user: { id: 'u1', name: 'Ada', email: 'ada@example.com', role: 'member', scopes: ['read'] },
                }),
            ),
        });

        await expect(readSignedInIdentity(session)).resolves.toEqual({
            person: { id: 'u1', email: 'ada@example.com', name: 'Ada' },
            organization: { id: 'org_1', name: 'Acme', slug: 'acme' },
            role: 'member',
        });
    });

    it('treats a person whoami without a user as a contract break, not as no one', async () => {
        const io = createTestCliIo(createSignedInTestState());
        const session = await resolveCliSession({
            io,
            clock: createTestClock(),
            fetchImplementation: withTestTokenEndpoint(async () =>
                jsonResponse({ organization: { id: 'org_1', name: 'Acme', slug: 'acme' } }),
            ),
        });

        await expect(readSignedInIdentity(session)).rejects.toMatchObject({ code: 'CLI_ORGANIZATION_IDENTITY_INVALID' });
    });

    it('refuses a recovery step under another organization', () => {
        expect(() => assertExpectedOrganizationId('org-reviewed', 'org-active')).toThrow(
            expect.objectContaining({
                code: 'CLI_ORGANIZATION_MISMATCH',
                safeDetails: { expected_organization_id: 'org-reviewed', actual_organization_id: 'org-active' },
            }),
        );
    });
});
