import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import { classifyApiResponse, sendApiRequest } from '../http/http-transport.ts';
import type { CliSession } from './cli-session.ts';

const organizationSchema = z.object({ id: z.string(), name: z.string(), slug: z.string() });

/**
 * `GET /v1/whoami`. `organization` is the credential's own: an API key's, or the one in a person's token.
 * `user` is present only for a person: who signed in, their role in that organization, and the token's scopes.
 */
const credentialIdentitySchema = z.object({
    organization: organizationSchema,
    user: z.object({ id: z.string(), name: z.string(), email: z.string(), role: z.string(), scopes: z.array(z.string()) }).optional(),
});

/** Verified identity behind the active credential, as `GET /v1/whoami` returns it. */
type CredentialIdentity = z.infer<typeof credentialIdentitySchema>;

/** Who is signed in and the organization their requests act in, as `auth login`, `auth status` and `org switch` report it. */
export interface SignedInIdentity {
    readonly person: { readonly id: string; readonly email: string; readonly name: string };
    readonly organization: { readonly id: string; readonly slug: string; readonly name: string };
    /** The person's role in that organization: `owner`, `admin` or `member`. */
    readonly role: string;
}

/** Fetches the organization behind the active credential without exposing credential material. */
export async function resolveCredentialOrganization(session: CliSession): Promise<CredentialIdentity> {
    const response = classifyApiResponse(
        await sendApiRequest(
            session.fetch,
            new URL('whoami', session.apiUrl),
            { method: 'GET', headers: { Accept: 'application/json' } },
            { retryableTransportFailure: true },
        ),
        { secrets: session.secrets },
    );
    const result = credentialIdentitySchema.safeParse(response.parsedBody);
    if (!result.success) throw createIdentityInvalid();
    return result.data;
}

/** Asks `GET /v1/whoami` who a person's sign-in is for; an answer without `user` is a contract break. */
export async function readSignedInIdentity(session: CliSession): Promise<SignedInIdentity> {
    const { organization, user } = await resolveCredentialOrganization(session);
    if (user === undefined) throw createIdentityInvalid();
    return { person: { id: user.id, email: user.email, name: user.name }, organization, role: user.role };
}

/** Refuses a recovery step when the active credential belongs to a different organization. */
export function assertExpectedOrganizationId(expectedOrganizationId: string | undefined, actualOrganizationId: string): void {
    if (expectedOrganizationId === undefined || expectedOrganizationId === actualOrganizationId) return;
    throw new CliExit('The active Modem credential belongs to a different organization than this recovery step', 3, {
        code: 'CLI_ORGANIZATION_MISMATCH',
        safeDetails: { expected_organization_id: expectedOrganizationId, actual_organization_id: actualOrganizationId },
        nextStep: { action: 'verify_identity', argv: ['modem', 'whoami', '--json'] },
    });
}

function createIdentityInvalid(): CliExit {
    return new CliExit('The Modem API returned an unrecognized organization identity', 1, {
        code: 'CLI_ORGANIZATION_IDENTITY_INVALID',
    });
}
