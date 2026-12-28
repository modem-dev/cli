import { z } from 'zod';
import type { CliSession } from '../auth/cli-session.ts';
import { CliExit } from '../core/cli-errors.ts';
import { classifyApiResponse, sendApiRequest } from '../http/http-transport.ts';

/** The list endpoint's maximum page size. */
const INTEGRATIONS_PAGE_LIMIT = 100;
/** Bound on pages read in one listing, so a misbehaving server cannot loop the CLI forever. */
const MAX_INTEGRATIONS_PAGES = 20;

/** Lowercase letters, digits and hyphens: the only slugs the API issues, and safe in a URL and an argv. */
export const integrationSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/u);

/**
 * The fields of a `GET /v1/integrations` row this CLI uses, typed as the bundled OpenAPI spec declares them.
 * Every other field is ignored, so one the CLI does not need cannot make a row unreadable.
 */
export const integrationRowSchema = z.object({
    slug: z.string(),
    displayName: z.string(),
    state: z.enum(['connected', 'not-connected', 'available', 'locked']),
    requiredPlan: z.string().optional(),
    healthIssues: z.array(z.object({ message: z.string() })),
    externalName: z.string().optional(),
    connectedAt: z.string().optional(),
    settingsUrl: z.string(),
    connectUrl: z.string().optional(),
});

/** One integration as the API lists it. */
export type IntegrationRow = z.infer<typeof integrationRowSchema>;

/** The name of a row that is otherwise unreadable, only when it is safe to repeat. */
const rowNameSchema = z.object({ slug: integrationSlugSchema });

const integrationsPageSchema = z.object({
    data: z.array(z.unknown()),
    totalCount: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    limit: z.number().int().positive(),
});

/**
 * Reads every page of `GET /v1/integrations`, optionally narrowed by the endpoint's `search`.
 *
 * The list is the only truth about what is connected, so a row this CLI cannot read fails the listing and is
 * named: leaving it out would report the integration as missing.
 */
export async function listIntegrations(session: CliSession, search?: string): Promise<IntegrationRow[]> {
    const rows: IntegrationRow[] = [];
    for (let page = 1; page <= MAX_INTEGRATIONS_PAGES; page += 1) {
        const url = new URL('integrations', session.apiUrl);
        if (search !== undefined) url.searchParams.set('search', search);
        url.searchParams.set('limit', String(INTEGRATIONS_PAGE_LIMIT));
        url.searchParams.set('page', String(page));
        const response = classifyApiResponse(
            await sendApiRequest(
                session.fetch,
                url,
                { method: 'GET', headers: { Accept: 'application/json' } },
                { retryableTransportFailure: true },
            ),
            { secrets: session.secrets, credentialKind: session.kind },
        );
        const envelope = integrationsPageSchema.safeParse(response.parsedBody);
        if (!envelope.success) {
            throw new CliExit('The Modem API returned an unrecognized integration list', 1, { code: 'CLI_RESPONSE_INVALID' });
        }
        for (const [index, candidate] of envelope.data.data.entries()) {
            const row = integrationRowSchema.safeParse(candidate);
            if (!row.success) {
                const name = rowNameSchema.safeParse(candidate).data?.slug ?? `row ${index + 1} of page ${page}`;
                throw new CliExit(`The Modem API returned an integration this CLI cannot read: ${name}`, 1, {
                    code: 'CLI_RESPONSE_INVALID',
                    safeDetails: { integration: name },
                    fieldIssues: row.error.issues.map((issue) => ({ path: `/${issue.path.join('/')}`, message: issue.message })),
                });
            }
            rows.push(row.data);
        }
        if (envelope.data.page * envelope.data.limit >= envelope.data.totalCount || envelope.data.data.length === 0) break;
    }
    return rows;
}

/** Finds the row for `slug`, or fails with the command that lists what is available. */
export async function findIntegration(session: CliSession, slug: string): Promise<IntegrationRow> {
    const row = (await listIntegrations(session, slug)).find((candidate) => candidate.slug === slug);
    if (row !== undefined) return row;
    throw new CliExit(`No integration named "${slug}" is available to this organization`, 4, {
        code: 'CLI_INTEGRATION_NOT_FOUND',
        safeDetails: { slug },
        nextStep: { action: 'list_commands', argv: ['modem', 'integrations', 'list'] },
    });
}

/**
 * Prefixes a dashboard-relative path with the dashboard origin, refusing anything that would leave it:
 * a scheme, a protocol-relative `//host`, or a backslash a browser would normalize into one.
 */
export function resolveDashboardPath(relativePath: string | undefined, appUrl: URL): string | undefined {
    if (relativePath === undefined || !relativePath.startsWith('/') || relativePath.startsWith('//') || relativePath.includes('\\')) {
        return undefined;
    }
    const url = new URL(relativePath, appUrl);
    return url.origin === appUrl.origin ? url.toString() : undefined;
}
