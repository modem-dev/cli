import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import type { CliFetch, CliHttpResponse } from '../http/http-contracts.ts';
import { sendApiRequest } from '../http/http-transport.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import { redactKnownSecretText } from '../safety/secret-redaction.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { isSafeEndpointUrl, type ModemOrigins } from './cli-config.ts';

/**
 * WorkOS AuthKit Agent Registration, as the issuer's generated `auth.md` describes it:
 *
 * - discovery: the API's protected-resource metadata names the AuthKit issuer, whose authorization-server
 *   metadata carries an `agent_auth` block;
 * - `POST {identity}` with `service_auth` registers for a person's email and returns a claim token;
 * - `POST {claim}` mints a fresh claim attempt (a link for the person); `POST {claim}/complete` redeems the code
 *   the claim page showed them for an assertion and a rotating refresh token;
 * - `POST {token}` exchanges the assertion (JWT bearer grant) for a five-minute access token. Every exchange names
 *   the server the token is for (`resource`, RFC 8707), so its `aud` is that server: the `/v1` API and the MCP
 *   server each accept only a token minted for their own address;
 * - `POST {identity}` with `refresh` rotates the assertion and refresh token; `POST {revocation}` ends the registration.
 *
 * Every call here carries a secret (a claim token, an assertion, a refresh token) and none reaches output:
 * failures name the server's error code and a redacted, terminal-safe message only.
 */

/** Overrides discovery: the AuthKit domain to register with, as an https origin or a bare host. */
export const MODEM_AUTHKIT_DOMAIN_ENVIRONMENT_VARIABLE = 'MODEM_AUTHKIT_DOMAIN';

const JWT_BEARER_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
/** How long one sign-in request may wait for response headers, and then for the whole body. */
const SIGN_IN_HEADER_TIMEOUT_MS = 15_000;
const SIGN_IN_BODY_TIMEOUT_MS = 5_000;
/** The longest one sign-in request can take. A process refreshing or revoking holds the credential lock for this long. */
export const SIGN_IN_REQUEST_DEADLINE_MS = SIGN_IN_HEADER_TIMEOUT_MS + SIGN_IN_BODY_TIMEOUT_MS;
/** How the HTTP transport names a deadline that passed, in terms of an API request. */
const HTTP_DEADLINE_CODES: ReadonlySet<string> = new Set([
    'CLI_HTTP_HEADER_TIMEOUT',
    'CLI_HTTP_BODY_TIMEOUT',
    'CLI_HTTP_BODY_TOTAL_TIMEOUT',
]);
/** Bound on a server-supplied error message retained for display. */
const MAX_ERROR_MESSAGE_LENGTH = 300;
/** Names this client to AuthKit, so its logs can tell the CLI from a browser. */
const CLI_USER_AGENT = `modem-cli/${MODEM_CLI_VERSION}`;

/** The AuthKit endpoints one sign-in uses. Every one is on the issuer's origin, so a secret never leaves it. */
export interface AuthkitEndpoints {
    readonly issuer: string;
    readonly identity_endpoint: string;
    readonly claim_endpoint: string;
    readonly token_endpoint: string;
    readonly revocation_endpoint: string;
}

export const authkitEndpointsSchema = z.strictObject({
    issuer: z.string().min(1),
    identity_endpoint: z.string().min(1),
    claim_endpoint: z.string().min(1),
    token_endpoint: z.string().min(1),
    revocation_endpoint: z.string().min(1),
});

const protectedResourceSchema = z.object({ authorization_servers: z.array(z.string()).min(1) });
const protectedResourceIdentifierSchema = z.object({ resource: z.string().min(1) });
const authorizationServerSchema = z.object({
    issuer: z.string(),
    token_endpoint: z.string().optional(),
    revocation_endpoint: z.string().optional(),
    agent_auth: z.object({ identity_endpoint: z.string(), claim_endpoint: z.string() }).optional(),
});

const attemptSchema = z.object({ verification_uri: z.string().min(1) });
const registrationSchema = z.object({ claim: z.object({ token: z.string().min(1), attempt: attemptSchema.optional() }) });
const attemptResponseSchema = z.object({ attempt: attemptSchema });
const identitySchema = z.object({
    identity: z.object({ assertion: z.string().min(1), refresh_token: z.object({ value: z.string().min(1) }) }),
});
const accessTokenResponseSchema = z.object({ access_token: z.string().min(1) });
const accessTokenClaimsSchema = z.object({ exp: z.number().int().positive(), org_id: z.string().min(1).optional() });
const assertionClaimsSchema = z.object({ exp: z.number().int().positive() });
/** Agent endpoints answer `{code, message}`; the OAuth endpoints answer `{error, error_description}`. */
const errorBodySchema = z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    error: z.string().optional(),
    error_description: z.string().optional(),
    retry_after: z.number().nonnegative().optional(),
});

/** The verified identity `claim/complete` and `refresh` return once; it must be stored before anything else. */
export interface AgentIdentity {
    readonly assertion: string;
    readonly refreshToken: string;
}

/** A minted access token and what it says about itself, read unverified: the Modem API verifies every token. */
export interface AgentAccessToken {
    readonly accessToken: string;
    /** Epoch milliseconds, from `exp`. */
    readonly expiresAt: number;
    /** The WorkOS organization picked on the claim page (`org_id`). */
    readonly organizationId: string | undefined;
}

/** A refusal the caller branches on, by the server's error code. */
export interface AgentAuthRefusal {
    readonly outcome: 'refused';
    readonly error: string;
}

/**
 * Finds the AuthKit issuer and its agent endpoints. `MODEM_AUTHKIT_DOMAIN` names the issuer directly;
 * otherwise the API's protected-resource metadata (`/.well-known/oauth-protected-resource/v1`, RFC 9728)
 * names it. The issuer's own metadata must name itself and carry `agent_auth`; every endpoint in it must be
 * on the issuer's origin.
 */
export async function discoverAuthkitEndpoints(fetchImplementation: CliFetch, io: CliIo, origins: ModemOrigins): Promise<AuthkitEndpoints> {
    const issuer =
        parseAuthkitDomain(io.env[MODEM_AUTHKIT_DOMAIN_ENVIRONMENT_VARIABLE]) ??
        (await readApiAuthorizationServer(fetchImplementation, origins));
    const response = await sendDiscoveryRequest(fetchImplementation, new URL('/.well-known/oauth-authorization-server', issuer));
    const metadata = authorizationServerSchema.safeParse(response.parsedBody);
    if (response.status !== 200 || !metadata.success || trimTrailingSlash(metadata.data.issuer) !== issuer.origin) {
        throw createDiscoveryFailure('authorization_server', response.status);
    }
    const agentAuth = metadata.data.agent_auth;
    if (agentAuth === undefined) throw createSignInUnavailable('agent_auth_missing');
    const onIssuer = (value: string | undefined, fallbackPath: string): string => {
        const url = value === undefined ? new URL(fallbackPath, issuer) : parseUrl(value);
        if (url === undefined || url.origin !== issuer.origin || !isSafeEndpointUrl(url))
            throw createDiscoveryFailure('endpoint_origin', response.status);
        return url.toString();
    };
    return {
        issuer: issuer.origin,
        identity_endpoint: onIssuer(agentAuth.identity_endpoint, '/agent/identity'),
        claim_endpoint: onIssuer(agentAuth.claim_endpoint, '/agent/identity/claim'),
        token_endpoint: onIssuer(metadata.data.token_endpoint, '/oauth2/token'),
        revocation_endpoint: onIssuer(metadata.data.revocation_endpoint, '/oauth2/revoke'),
    };
}

/** The issuer `MODEM_AUTHKIT_DOMAIN` names, or undefined when it is unset. A bare host means https. */
export function parseAuthkitDomain(rawValue: string | undefined): URL | undefined {
    const value = rawValue?.trim();
    if (!value) return undefined;
    const url = parseUrl(value.includes('://') ? value : `https://${value}`);
    if (url === undefined || !isSafeEndpointUrl(url) || (url.pathname !== '/' && url.pathname !== '')) {
        throw new CliExit(
            `${MODEM_AUTHKIT_DOMAIN_ENVIRONMENT_VARIABLE} must be an https origin or host, or http on localhost, with no path, credentials, query, or fragment`,
            3,
            { code: 'CLI_ORIGIN_OVERRIDE_INVALID', safeDetails: { variable: MODEM_AUTHKIT_DOMAIN_ENVIRONMENT_VARIABLE } },
        );
    }
    return new URL(url.origin);
}

/** Reads `authorization_servers[0]` from the API's protected-resource metadata. */
async function readApiAuthorizationServer(fetchImplementation: CliFetch, origins: ModemOrigins): Promise<URL> {
    const response = await sendDiscoveryRequest(fetchImplementation, protectedResourceMetadataUrl(origins.apiUrl));
    if (response.status === 404) throw createSignInUnavailable('protected_resource_missing');
    const metadata = protectedResourceSchema.safeParse(response.parsedBody);
    const issuer = metadata.success ? parseUrl(metadata.data.authorization_servers[0] ?? '') : undefined;
    if (response.status !== 200 || issuer === undefined || !isSafeEndpointUrl(issuer))
        throw createDiscoveryFailure('protected_resource', response.status);
    return new URL(issuer.origin);
}

/**
 * The resource indicator a token for `endpoint` is minted with: the `resource` its protected-resource metadata
 * (RFC 9728) names when that answers 200, otherwise the endpoint itself without a trailing slash. Production's
 * `/v1` and every MCP server publish metadata; another deployment's `/v1` does not, and its address is its
 * resource. A `resource` on another origin is refused, as RFC 9728 section 3.3 requires.
 */
export async function discoverResourceIndicator(fetchImplementation: CliFetch, endpoint: URL): Promise<string> {
    const response = await sendDiscoveryRequest(fetchImplementation, protectedResourceMetadataUrl(endpoint));
    if (response.status !== 200) return trimTrailingSlash(endpoint.toString());
    const metadata = protectedResourceIdentifierSchema.safeParse(response.parsedBody);
    const resource = metadata.success ? parseUrl(metadata.data.resource) : undefined;
    if (!metadata.success || resource === undefined || resource.origin !== endpoint.origin || !isSafeEndpointUrl(resource)) {
        throw createDiscoveryFailure('resource_indicator', response.status);
    }
    return metadata.data.resource;
}

/** RFC 9728 section 3.1: the well-known segment goes between the host and the resource's path. */
function protectedResourceMetadataUrl(endpoint: URL): URL {
    return new URL(`/.well-known/oauth-protected-resource${trimTrailingSlash(endpoint.pathname)}`, endpoint);
}

/** `POST {identity}` with `service_auth`: registers for `email`. The response's first attempt is used when it has one. */
export async function registerServiceAuth(
    fetchImplementation: CliFetch,
    endpoints: AuthkitEndpoints,
    email: string,
): Promise<
    { readonly outcome: 'registered'; readonly claimToken: string; readonly verificationUri: string | undefined } | AgentAuthRefusal
> {
    const response = await sendAgentAuthJson(fetchImplementation, endpoints.identity_endpoint, { type: 'service_auth', login_hint: email });
    const parsed = registrationSchema.safeParse(response.parsedBody);
    if (response.status === 200 && parsed.success) {
        return { outcome: 'registered', claimToken: parsed.data.claim.token, verificationUri: parsed.data.claim.attempt?.verification_uri };
    }
    return refusalOrThrow(response, 'Sign-in could not be started', []);
}

/** `POST {claim}`: mints a new claim attempt for a stored claim token, returning its link. */
export async function mintClaimAttempt(
    fetchImplementation: CliFetch,
    endpoints: AuthkitEndpoints,
    claimToken: string,
    email: string,
): Promise<{ readonly outcome: 'minted'; readonly verificationUri: string } | AgentAuthRefusal> {
    const secrets = [claimToken];
    const response = await sendAgentAuthJson(fetchImplementation, endpoints.claim_endpoint, {
        type: 'service_auth',
        claim_token: claimToken,
        login_hint: email,
    });
    const parsed = attemptResponseSchema.safeParse(response.parsedBody);
    if (response.status === 200 && parsed.success) return { outcome: 'minted', verificationUri: parsed.data.attempt.verification_uri };
    return refusalOrThrow(response, 'A new sign-in link could not be made', secrets);
}

/** `POST {claim}/complete`: redeems the code the person read off the claim page. */
export async function completeClaim(
    fetchImplementation: CliFetch,
    endpoints: AuthkitEndpoints,
    claimToken: string,
    userCode: string,
): Promise<({ readonly outcome: 'claimed' } & AgentIdentity) | AgentAuthRefusal> {
    const secrets = [claimToken];
    const url = `${endpoints.claim_endpoint.replace(/\/+$/u, '')}/complete`;
    const response = await sendAgentAuthJson(fetchImplementation, url, { claim_token: claimToken, user_code: userCode });
    const identity = identitySchema.safeParse(response.parsedBody);
    if (response.status === 200 && identity.success) return { outcome: 'claimed', ...toAgentIdentity(identity.data) };
    return refusalOrThrow(response, 'The sign-in code could not be checked', secrets);
}

/** `POST {identity}` with `refresh`: rotates the assertion and the refresh token. The old refresh token is spent. */
export async function refreshAgentIdentity(
    fetchImplementation: CliFetch,
    endpoints: AuthkitEndpoints,
    refreshToken: string,
): Promise<({ readonly outcome: 'refreshed' } & AgentIdentity) | AgentAuthRefusal> {
    const secrets = [refreshToken];
    const response = await sendAgentAuthJson(fetchImplementation, endpoints.identity_endpoint, {
        type: 'refresh',
        refresh_token: refreshToken,
    });
    const identity = identitySchema.safeParse(response.parsedBody);
    if (response.status === 200 && identity.success) return { outcome: 'refreshed', ...toAgentIdentity(identity.data) };
    return refusalOrThrow(response, 'The sign-in could not be refreshed', secrets);
}

/**
 * `POST {token}` with the JWT bearer grant: exchanges the assertion for a short-lived access token for `resource`
 * (from {@link discoverResourceIndicator}), which WorkOS must have registered as a resource indicator.
 */
export async function exchangeAssertion(
    fetchImplementation: CliFetch,
    endpoints: AuthkitEndpoints,
    assertion: string,
    resource: string,
): Promise<({ readonly outcome: 'granted' } & AgentAccessToken) | AgentAuthRefusal> {
    const secrets = [assertion];
    const response = await sendAgentAuthForm(fetchImplementation, endpoints.token_endpoint, {
        grant_type: JWT_BEARER_GRANT_TYPE,
        assertion,
        resource,
    });
    const token = accessTokenResponseSchema.safeParse(response.parsedBody);
    const claims = token.success ? readJwtClaims(token.data.access_token, accessTokenClaimsSchema) : undefined;
    if (response.status === 200 && token.success && claims !== undefined) {
        return { outcome: 'granted', accessToken: token.data.access_token, expiresAt: claims.exp * 1000, organizationId: claims.org_id };
    }
    if (response.status === 200) throw createEndpointFailure(response, 'The sign-in server returned an unreadable access token', secrets);
    return refusalOrThrow(response, 'An access token could not be obtained', secrets);
}

/**
 * `POST {revocation}` for the refresh token: ends the whole registration. 200 means it is gone, including
 * for a token the server no longer knows. Any other answer throws, so the caller keeps its credentials.
 */
export async function revokeAgentIdentity(fetchImplementation: CliFetch, endpoints: AuthkitEndpoints, refreshToken: string): Promise<void> {
    const secrets = [refreshToken];
    const response = await sendAgentAuthForm(fetchImplementation, endpoints.revocation_endpoint, {
        token_type_hint: 'refresh_token',
        token: refreshToken,
    });
    if (response.status === 200) return;
    throw createEndpointFailure(response, 'The sign-in could not be revoked', secrets, 'CLI_SIGN_OUT_FAILED');
}

/** When the assertion expires (epoch ms), if it says; the CLI refreshes ahead of it instead of spending a refused exchange. */
export function readAssertionExpiry(assertion: string): number | undefined {
    const claims = readJwtClaims(assertion, assertionClaimsSchema);
    return claims === undefined ? undefined : claims.exp * 1000;
}

function toAgentIdentity(parsed: z.infer<typeof identitySchema>): AgentIdentity {
    return { assertion: parsed.identity.assertion, refreshToken: parsed.identity.refresh_token.value };
}

function sendDiscoveryRequest(fetchImplementation: CliFetch, url: URL): Promise<CliHttpResponse> {
    return sendSignInRequest(fetchImplementation, url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': CLI_USER_AGENT },
    });
}

/** Sends one sign-in request within {@link SIGN_IN_REQUEST_DEADLINE_MS}, reporting a missed deadline as the sign-in service's. */
async function sendSignInRequest(fetchImplementation: CliFetch, url: URL, init: RequestInit): Promise<CliHttpResponse> {
    try {
        return await sendApiRequest(fetchImplementation, url, init, {
            retryableTransportFailure: true,
            headerTimeoutMs: SIGN_IN_HEADER_TIMEOUT_MS,
            bodyTotalTimeoutMs: SIGN_IN_BODY_TIMEOUT_MS,
        });
    } catch (cause) {
        if (!(cause instanceof CliExit) || !HTTP_DEADLINE_CODES.has(cause.code)) throw cause;
        throw new CliExit('The sign-in service did not answer in time; try again shortly', 1, {
            code: 'CLI_SIGN_IN_SERVICE_UNAVAILABLE',
            retryable: true,
            safeDetails: cause.safeDetails,
            cause,
        });
    }
}

function sendAgentAuthJson(fetchImplementation: CliFetch, url: string, body: Record<string, string>): Promise<CliHttpResponse> {
    return sendAgentAuthRequest(fetchImplementation, url, 'application/json', JSON.stringify(body));
}

function sendAgentAuthForm(fetchImplementation: CliFetch, url: string, form: Record<string, string>): Promise<CliHttpResponse> {
    return sendAgentAuthRequest(fetchImplementation, url, 'application/x-www-form-urlencoded', new URLSearchParams(form).toString());
}

/**
 * Sends one request to AuthKit. A 5xx and `rate_limit_exceeded` are thrown here as retryable failures, as
 * `auth.md` says to back off and retry them; everything else is returned for the caller to classify.
 */
async function sendAgentAuthRequest(
    fetchImplementation: CliFetch,
    url: string,
    contentType: string,
    body: string,
): Promise<CliHttpResponse> {
    const response = await sendSignInRequest(fetchImplementation, new URL(url), {
        method: 'POST',
        headers: { 'Content-Type': contentType, Accept: 'application/json', 'User-Agent': CLI_USER_AGENT },
        body,
    });
    const error = readErrorBody(response);
    if (response.status === 429 || error?.code === 'rate_limit_exceeded') {
        const retryAfterSeconds = error?.retryAfter ?? parseRetryAfterHeader(response.headers.get('retry-after'));
        if (retryAfterSeconds === undefined) {
            throw new CliExit('Too many sign-in attempts; wait and try again', 5, {
                code: 'CLI_SIGN_IN_RATE_LIMITED',
                status: response.status,
                retryable: true,
            });
        }
        throw new CliExit(`Too many sign-in attempts; try again in ${retryAfterSeconds} seconds`, 5, {
            code: 'CLI_SIGN_IN_RATE_LIMITED',
            status: response.status,
            retryable: true,
            retryAfter: String(retryAfterSeconds),
            safeDetails: { retry_after_seconds: retryAfterSeconds },
        });
    }
    if (response.status >= 500) {
        throw new CliExit('The sign-in service is unavailable right now; try again shortly', 1, {
            code: 'CLI_SIGN_IN_SERVICE_UNAVAILABLE',
            status: response.status,
            retryable: true,
        });
    }
    return response;
}

/** A 4xx with a recognisable error code is a refusal the caller branches on; anything else is a failure. */
function refusalOrThrow(response: CliHttpResponse, message: string, secrets: readonly string[]): AgentAuthRefusal {
    const error = readErrorBody(response);
    if (response.status >= 400 && response.status < 500 && error?.code !== undefined) {
        if (error.code === 'service_auth_registration_disabled' || error.code === 'auth_method_disabled') {
            throw createSignInUnavailable(error.code);
        }
        return { outcome: 'refused', error: sanitizeServerText(error.code, secrets) };
    }
    throw createEndpointFailure(response, message, secrets);
}

function readErrorBody(
    response: CliHttpResponse,
): { readonly code: string | undefined; readonly retryAfter: number | undefined } | undefined {
    const parsed = errorBodySchema.safeParse(response.parsedBody);
    if (!parsed.success) return undefined;
    return { code: parsed.data.code ?? parsed.data.error, retryAfter: parsed.data.retry_after };
}

function parseRetryAfterHeader(value: string | null): number | undefined {
    if (value === null || !/^\d+$/u.test(value.trim())) return undefined;
    return Number(value.trim());
}

/** Reads a JWT's payload without verifying it, or undefined when it is not one or lacks the claims. */
function readJwtClaims<Schema extends z.ZodType>(token: string, schema: Schema): z.infer<Schema> | undefined {
    const payload = token.split('.')[1];
    if (payload === undefined) return undefined;
    try {
        const claims = schema.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
        return claims.success ? claims.data : undefined;
    } catch {
        return undefined;
    }
}

function parseUrl(value: string): URL | undefined {
    try {
        return new URL(value);
    } catch {
        return undefined;
    }
}

function trimTrailingSlash(value: string): string {
    return value.replace(/\/+$/u, '');
}

/** This deployment does not offer agent sign-in: no discovery route, no `agent_auth`, or service auth switched off. */
function createSignInUnavailable(reason: string): CliExit {
    return new CliExit('This Modem deployment does not offer CLI sign-in yet; set MODEM_API_KEY to an organization API key instead', 1, {
        code: 'CLI_SIGN_IN_UNAVAILABLE',
        safeDetails: { reason },
    });
}

function createDiscoveryFailure(stage: string, status: number): CliExit {
    return new CliExit('The Modem sign-in settings could not be read', 1, {
        code: 'CLI_SIGN_IN_DISCOVERY_FAILED',
        status,
        retryable: status >= 500,
        safeDetails: { stage, status },
    });
}

/** A sign-in endpoint failure naming only the server's error code and the HTTP status. */
function createEndpointFailure(
    response: CliHttpResponse,
    message: string,
    secrets: readonly string[],
    code = 'CLI_SIGN_IN_FAILED',
): CliExit {
    const error = readErrorBody(response)?.code;
    const safeError = error === undefined ? undefined : sanitizeServerText(error, secrets);
    return new CliExit(message, 1, {
        code,
        status: response.status,
        retryable: response.status >= 500,
        safeDetails: safeError === undefined ? { status: response.status } : { status: response.status, error: safeError },
    });
}

/** Redacts known secrets from, bounds, and terminal-escapes one server-supplied string. */
function sanitizeServerText(value: string, secrets: readonly string[]): string {
    return renderTerminalSafeText(redactKnownSecretText(value, secrets)).slice(0, MAX_ERROR_MESSAGE_LENGTH);
}
