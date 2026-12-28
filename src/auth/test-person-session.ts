import type { CliClock } from '../core/cli-clock.ts';
import { TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import type { CliProtocolObject, CliProtocolValue } from '../output/cli-output.ts';
import type { StoredPersonCredential } from './credential-store.ts';

/** The dashboard origin test sign-ins are issued by. */
export const TEST_APP_ORIGIN = 'https://app.modem.dev';
/** The AuthKit issuer test sign-ins were registered with, and its endpoints as discovery names them. */
export const TEST_AUTHKIT_ISSUER = 'https://authkit.modem.test';
export const TEST_AUTHKIT_ENDPOINTS = {
    issuer: TEST_AUTHKIT_ISSUER,
    identity_endpoint: `${TEST_AUTHKIT_ISSUER}/agent/identity`,
    claim_endpoint: `${TEST_AUTHKIT_ISSUER}/agent/identity/claim`,
    token_endpoint: `${TEST_AUTHKIT_ISSUER}/oauth2/token`,
    revocation_endpoint: `${TEST_AUTHKIT_ISSUER}/oauth2/revoke`,
} as const;
/** The email test sign-ins were registered for. */
export const TEST_LOGIN_EMAIL = 'ada@example.test';
/** The WorkOS organization a signed-in test person picked on the claim page. */
export const TEST_WORKOS_ORGANIZATION_ID = 'org_01TESTORGANIZATION';
/** The fixed instant every test clock starts at. */
export const TEST_CLOCK_START_MS = Date.UTC(2026, 11, 14, 12, 0, 0);

/** A clock whose sleeps advance time instantly, recording each requested wait. */
export interface TestCliClock extends CliClock {
    readonly sleeps: number[];
    advance(milliseconds: number): void;
}

/** Creates a deterministic clock; `sleep` yields to the event loop once so concurrent work can interleave. */
export function createTestClock(startMs = TEST_CLOCK_START_MS): TestCliClock {
    let now = startMs;
    const sleeps: number[] = [];
    return {
        sleeps,
        now: () => now,
        advance: (milliseconds) => {
            now += milliseconds;
        },
        sleep: async (milliseconds) => {
            sleeps.push(milliseconds);
            now += milliseconds;
            await new Promise((resolve) => setImmediate(resolve));
        },
    };
}

/** Serializes a stored person credential (an agent registration) for a test file map. */
export function createPersonCredentialFile(credential: Partial<StoredPersonCredential> = {}): string {
    return JSON.stringify({
        person: {
            app_origin: TEST_APP_ORIGIN,
            api_origin: 'https://api.modem.dev',
            mcp_origin: 'https://mcp.modem.dev',
            authkit: TEST_AUTHKIT_ENDPOINTS,
            email: TEST_LOGIN_EMAIL,
            assertion: 'assertion_1',
            refresh_token: 'refresh_1',
            workos_organization_id: TEST_WORKOS_ORGANIZATION_ID,
            ...credential,
        },
    });
}

/** Files and environment for a person already signed in with `credential`. */
export function createSignedInTestState(credential: Partial<StoredPersonCredential> = {}) {
    return {
        env: { HOME: TEST_CLI_HOME },
        files: { [TEST_CLI_CREDENTIAL_PATH]: createPersonCredentialFile(credential) },
    };
}

/**
 * An unsigned access token shaped like an agent registration's: the CLI reads only `exp` (seconds) and
 * `org_id` from it. `org_id: null` leaves the claim out, as a registration for no organization would.
 */
export function createTestAccessToken(claims: {
    readonly expiresAtMs: number;
    readonly orgId?: string | null;
    readonly id?: string;
}): string {
    const encode = (value: CliProtocolObject): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const orgId = claims.orgId === undefined ? TEST_WORKOS_ORGANIZATION_ID : claims.orgId;
    const payload: CliProtocolObject = { sub: 'agent_reg_01TEST', exp: Math.floor(claims.expiresAtMs / 1000), jti: claims.id ?? 'token_1' };
    if (orgId !== null) payload.org_id = orgId;
    return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.signature`;
}

/** A JSON response with the content type the transport parses. */
export function jsonResponse(body: CliProtocolValue, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** One request a fake server saw, with the facts tests assert on. */
export interface RecordedRequest {
    readonly method: string;
    readonly url: string;
    readonly authorization: string | null;
    readonly body: string;
}

/** Records a fetch call's method, URL, auth headers, and form or JSON body. */
export async function recordRequest(input: string | URL | Request, init?: RequestInit): Promise<RecordedRequest> {
    const headers = new Headers(init?.headers);
    const body = init?.body;
    return {
        method: init?.method ?? 'GET',
        url: String(input),
        authorization: headers.get('Authorization'),
        body: body === undefined || body === null ? '' : await new Response(body).text(),
    };
}

/**
 * Wraps a stub `fetch` so the AuthKit token endpoint answers every assertion exchange with a fresh access
 * token for the test organization, protected-resource metadata is absent (each token's resource is the
 * endpoint itself), and everything else goes to `handler`.
 */
export function withTestTokenEndpoint(
    handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
    options: { readonly expiresAtMs?: number; readonly orgId?: string | null } = {},
): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
    let minted = 0;
    return async (input, init) => {
        if (String(input) === TEST_AUTHKIT_ENDPOINTS.token_endpoint) {
            minted += 1;
            const accessToken = createTestAccessToken({
                expiresAtMs: options.expiresAtMs ?? TEST_CLOCK_START_MS + 5 * 60_000,
                orgId: options.orgId,
                id: `token_${minted}`,
            });
            return jsonResponse({ access_token: accessToken, token_type: 'Bearer', expires_in: 300 });
        }
        if (new URL(String(input)).pathname.startsWith('/.well-known/oauth-protected-resource')) return jsonResponse({}, 404);
        return handler(input, init);
    };
}
