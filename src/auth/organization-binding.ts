import { z } from 'zod';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliFetch } from '../http/http-contracts.ts';
import { classifyApiResponse, sendApiRequest } from '../http/http-transport.ts';
import { createApiRequestHeaders } from '../request/request-headers.ts';
import { MODEM_PRODUCTION_API_URL, type RedactedCredential } from './cli-config.ts';

const organizationIdentitySchema = z.object({
    organization: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
});

/** Verified immutable organization identity returned by `GET /v1/whoami`. */
export type OrganizationIdentity = z.infer<typeof organizationIdentitySchema>;

/** Fetches the organization behind the active credential without exposing credential material. */
export async function resolveCredentialOrganization(
    fetchImplementation: CliFetch,
    credential: RedactedCredential,
    nextSteps: readonly CliNextStep[] = [],
): Promise<OrganizationIdentity> {
    const apiKey = credential.reveal();
    const response = classifyApiResponse(
        await sendApiRequest(
            fetchImplementation,
            new URL('whoami', MODEM_PRODUCTION_API_URL),
            {
                method: 'GET',
                headers: createApiRequestHeaders([], credential),
            },
            { retryableTransportFailure: true },
        ),
        { secrets: [apiKey], nextSteps },
    );
    const result = organizationIdentitySchema.safeParse(response.parsedBody);
    if (!result.success) {
        throw new CliExit('The Modem API returned an unrecognized organization identity', 1, {
            code: 'CLI_ORGANIZATION_IDENTITY_INVALID',
            nextSteps,
        });
    }
    return result.data;
}

/** Refuses a recovery step when the active credential belongs to a different organization. */
export function assertExpectedOrganizationId(expectedOrganizationId: string | undefined, actualOrganizationId: string): void {
    if (expectedOrganizationId === undefined || expectedOrganizationId === actualOrganizationId) return;
    throw new CliExit('The active Modem credential belongs to a different organization than this recovery step', 3, {
        code: 'CLI_ORGANIZATION_MISMATCH',
        safeDetails: { expected_organization_id: expectedOrganizationId, actual_organization_id: actualOrganizationId },
        nextSteps: [{ action: 'verify_identity', argv: ['modem', 'whoami', '--json'] }],
    });
}
