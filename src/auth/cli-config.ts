import { CliExit, createAuthenticationNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import type { CredentialFailureReason } from './credential-store.ts';
import { getActiveProfile } from './profile-context.ts';

/** The production API root every CLI request uses unless `MODEM_API_URL` names another deployment. */
export const MODEM_PRODUCTION_API_URL = 'https://api.modem.dev/v1/';

/** The production dashboard origin sign-in and connect links use unless `MODEM_APP_URL` names another deployment. */
export const MODEM_PRODUCTION_DASHBOARD_URL = 'https://app.modem.dev/';

/** The production MCP endpoint (Streamable HTTP) `modem mcp` and `modem ask` call unless `MODEM_MCP_URL` names another. */
export const MODEM_PRODUCTION_MCP_URL = 'https://mcp.modem.dev/mcp';

/** Hosts a plain-HTTP origin override may name: a server on this machine, never one across a network. */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The API root and dashboard origin one invocation talks to. */
export interface ModemOrigins {
    /** The `/v1/` API root, always ending in a slash. */
    readonly apiUrl: URL;
    /** The dashboard origin, always with a `/` path. */
    readonly appUrl: URL;
    /** The MCP endpoint, exactly as requests address it. */
    readonly mcpUrl: URL;
}

/**
 * Resolves the API, dashboard and MCP endpoints. Each comes from `MODEM_API_URL`, `MODEM_APP_URL` or
 * `MODEM_MCP_URL` when set, otherwise from the active profile, otherwise production. An endpoint must be
 * HTTPS, or HTTP on a loopback host, and carry no credentials, query, or fragment. A sign-in records the
 * three origins it was made against, and its tokens are never sent anywhere else.
 */
export function resolveModemOrigins(io: CliIo): ModemOrigins {
    const profileOrigins = getActiveProfile(io).origins;
    const apiUrl = parseModemEndpoint(io.env.MODEM_API_URL, profileOrigins?.api_url ?? MODEM_PRODUCTION_API_URL, 'MODEM_API_URL');
    if (!apiUrl.pathname.endsWith('/')) apiUrl.pathname = `${apiUrl.pathname}/`;
    const appUrl = new URL(
        '/',
        parseModemEndpoint(io.env.MODEM_APP_URL, profileOrigins?.app_url ?? MODEM_PRODUCTION_DASHBOARD_URL, 'MODEM_APP_URL'),
    );
    const mcpUrl = parseModemEndpoint(io.env.MODEM_MCP_URL, profileOrigins?.mcp_url ?? MODEM_PRODUCTION_MCP_URL, 'MODEM_MCP_URL');
    return { apiUrl, appUrl, mcpUrl };
}

/** The three origins a stored sign-in, finished or pending, was made against. */
export interface SignInOrigins {
    readonly app_origin: string;
    readonly api_origin: string;
    readonly mcp_origin: string;
}

/** The origins of the deployment this invocation addresses, as a sign-in records them. */
export function describeSignInOrigins(origins: ModemOrigins): SignInOrigins {
    return { app_origin: origins.appUrl.origin, api_origin: origins.apiUrl.origin, mcp_origin: origins.mcpUrl.origin };
}

/** True when a stored sign-in was made against exactly the deployment this invocation addresses. */
export function isSignInFor(stored: SignInOrigins, origins: ModemOrigins): boolean {
    return (
        stored.app_origin === origins.appUrl.origin &&
        stored.api_origin === origins.apiUrl.origin &&
        stored.mcp_origin === origins.mcpUrl.origin
    );
}

/**
 * Parses one endpoint, refusing anything that could send a token somewhere unintended. `label` names what
 * supplied the value (an environment variable or a `profile add` option) in the failure.
 */
export function parseModemEndpoint(rawValue: string | undefined, fallbackValue: string, label: string): URL {
    const value = rawValue?.trim() || fallbackValue;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw createOriginOverrideError(label);
    }
    if (!isSafeEndpointUrl(url)) throw createOriginOverrideError(label);
    return url;
}

/** True for an https URL, or http on a loopback host, with no credentials, query, or fragment: safe to send a token to. */
export function isSafeEndpointUrl(url: URL): boolean {
    const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname));
    return secure && url.username === '' && url.password === '' && url.search === '' && url.hash === '';
}

/** One stable failure for an unusable origin override. */
function createOriginOverrideError(variableName: string): CliExit {
    return new CliExit(`${variableName} must be an https URL, or http on localhost, with no credentials, query, or fragment`, 3, {
        code: 'CLI_ORIGIN_OVERRIDE_INVALID',
        safeDetails: { variable: variableName },
    });
}

/**
 * Why no usable credential exists. The stored-file reasons, plus: `signed_out` — the refresh token is no
 * longer valid, so the stored sign-in was cleared; `other_origin` — the stored sign-in was issued by a
 * different deployment than the active profile or `MODEM_APP_URL`, `MODEM_API_URL` or `MODEM_MCP_URL` now
 * name, so its tokens are not sent; `legacy_api_key` — the file holds an org API key CLI 0.2.x stored,
 * which this CLI no longer sends.
 */
export type CliCredentialFailureReason = CredentialFailureReason | 'signed_out' | 'other_origin' | 'legacy_api_key';

/** Reasons whose state `modem auth login` can safely repair, so an executable recovery command is offered. */
const REPAIRABLE_CREDENTIAL_REASONS = new Set<CliCredentialFailureReason>([
    'missing',
    'invalid',
    'unprotected',
    'signed_out',
    'other_origin',
    'legacy_api_key',
]);

/** Human-safe message for each unavailable-credential reason; none reveals credential material. */
const CREDENTIAL_FAILURE_MESSAGES = {
    missing: 'No Modem credential is stored; run `modem auth login`',
    invalid: 'Stored Modem credential is invalid; run `modem auth login`',
    unreadable: 'Stored Modem credential could not be read',
    insecure: 'Stored Modem credential path is unsafe to read',
    unprotected: 'Stored Modem credential is readable by other users; run `modem auth login` to rewrite it at mode 0600, or chmod 600 it',
    signed_out: 'Your Modem sign-in has ended; run `modem auth login`',
    other_origin:
        'The stored Modem sign-in was made against a different deployment than MODEM_APP_URL, MODEM_API_URL or MODEM_MCP_URL now name; run `modem auth login`',
    legacy_api_key:
        'The stored Modem credential is an API key saved by CLI 0.2.x, which this CLI no longer uses; run `modem auth login` to sign in, or set MODEM_API_KEY',
} satisfies Record<CliCredentialFailureReason, string>;

/** Maps an unavailable-credential reason to `CLI_AUTH_REQUIRED`, offering login recovery only when it can repair. */
export function createCredentialAuthRequired(reason: CliCredentialFailureReason): CliExit {
    // Unsafe or unreadable paths identify the reason safely but omit executable recovery, since login cannot repair them.
    if (REPAIRABLE_CREDENTIAL_REASONS.has(reason)) {
        return new CliExit(CREDENTIAL_FAILURE_MESSAGES[reason], 2, {
            code: 'CLI_AUTH_REQUIRED',
            safeDetails: { reason },
            nextStep: createAuthenticationNextStep(),
        });
    }
    return new CliExit(CREDENTIAL_FAILURE_MESSAGES[reason], 2, {
        code: 'CLI_AUTH_REQUIRED',
        safeDetails: { reason },
    });
}
