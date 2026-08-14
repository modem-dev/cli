import { RedactedCredential } from './cli-config.ts';
import { assertExpectedOrganizationId, resolveCredentialOrganization } from './organization-binding.ts';

describe('organization binding', () => {
    it('resolves immutable organization identity with the active credential', async () => {
        let authorization: string | null = null;
        const identity = await resolveCredentialOrganization(
            async (_input, init) => {
                authorization = new Headers(init?.headers).get('Authorization');
                return Response.json({ organization: { id: 'org-1', name: 'Acme', slug: 'acme' } });
            },
            new RedactedCredential('modem_secret'),
        );

        expect(identity.organization.id).toBe('org-1');
        expect(authorization).toBe('Bearer modem_secret');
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
