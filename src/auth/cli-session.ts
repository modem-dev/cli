import { SYSTEM_CLI_CLOCK, type CliClock } from '../core/cli-clock.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createAuthenticationNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import type { CliFetch, CliSessionFetch } from '../http/http-contracts.ts';
import {
    discoverResourceIndicator,
    exchangeAssertion,
    MODEM_AUTHKIT_DOMAIN_ENVIRONMENT_VARIABLE,
    parseAuthkitDomain,
    readAssertionExpiry,
    refreshAgentIdentity,
    revokeAgentIdentity,
    type AgentAccessToken,
    type AgentIdentity,
    type AuthkitEndpoints,
} from './agent-registration.ts';
import { createCredentialAuthRequired, describeSignInOrigins, isSignInFor, resolveModemOrigins, type ModemOrigins } from './cli-config.ts';
import {
    acquireCredentialLock,
    deleteStoredCredential,
    modemApiKeySchema,
    readCredentialToEnd,
    readStoredCredential,
    writeStoredCredential,
    type StoredPersonCredential,
} from './credential-store.ts';

/** CI and other unattended callers authenticate with an org API key in this variable; it wins over the stored file. */
export const MODEM_API_KEY_ENVIRONMENT_VARIABLE = 'MODEM_API_KEY';
/** Re-mint this long before an access token or assertion expires, so a request never leaves with one about to lapse. */
const REFRESH_AHEAD_MS = 60_000;
/** The step that replaces a sign-in whose organization can no longer be used: a new sign-in, choosing again. */
const SIGN_IN_AGAIN_ARGV = ['--force'] as const;

/** The two servers a person's token is minted for; each accepts only a token whose `aud` is its own address. */
type TokenAudience = 'api' | 'mcp';

/** Where the active credential came from: `MODEM_API_KEY`, or the sign-in stored in the active profile. */
export type CliCredentialSource = 'environment' | 'file';

/**
 * The authenticated view of the API one command runs with.
 *
 * `fetch` adds `Authorization` to every request, refreshes a person's access token shortly before it
 * expires and once after a 401, and is otherwise the injected fetch. The organization is the credential's
 * own: an API key's, or the one the person chose when they signed in. `secrets` is a live list of every
 * token this session has held, for response redaction; pass the array itself so a token rotated
 * mid-command is redacted too.
 */
export interface CliSession {
    readonly kind: 'api_key' | 'person';
    readonly source: CliCredentialSource;
    readonly apiUrl: URL;
    readonly appUrl: URL;
    readonly mcpUrl: URL;
    readonly fetch: CliSessionFetch;
    readonly secrets: readonly string[];
}

/** An org API key from `MODEM_API_KEY`: the organization is fixed by the key. */
class ApiKeyCliSession implements CliSession {
    readonly kind = 'api_key';
    readonly source = 'environment';
    readonly apiUrl: URL;
    readonly appUrl: URL;
    readonly mcpUrl: URL;
    readonly secrets: readonly string[];
    readonly #apiKey: string;
    readonly #fetchImplementation: CliFetch;

    constructor(apiKey: string, origins: ModemOrigins, fetchImplementation: CliFetch) {
        this.#apiKey = apiKey;
        this.apiUrl = origins.apiUrl;
        this.appUrl = origins.appUrl;
        this.mcpUrl = origins.mcpUrl;
        this.secrets = [apiKey];
        this.#fetchImplementation = fetchImplementation;
    }

    readonly fetch: CliFetch = async (input, init) => {
        assertCredentialDestination(input, this);
        const headers = new Headers(init?.headers);
        headers.set('Authorization', `Bearer ${this.#apiKey}`);
        return this.#fetchImplementation(input, { ...init, headers, redirect: 'manual' });
    };
}

/**
 * A signed-in person: a WorkOS Agent Registration acting for them in the one organization they picked on the
 * claim page. The stored assertion is exchanged for five-minute access tokens, held only in memory and
 * re-minted shortly before they lapse or once after a 401. There is one per audience: requests to the MCP
 * endpoint carry a token minted for it, and every other request one minted for the `/v1` API. An expired
 * assertion is refreshed, which rotates the refresh token; the rotated identity is stored before anything else
 * happens.
 */
export class PersonCliSession implements CliSession {
    readonly kind = 'person';
    readonly source = 'file';
    readonly apiUrl: URL;
    readonly appUrl: URL;
    readonly mcpUrl: URL;
    readonly secrets: string[] = [];
    #stored: StoredPersonCredential;
    /** The organization this command acts in from its first request to its last, once the sign-in has named one. */
    #organizationId: string | undefined;
    readonly #accessTokens = new Map<TokenAudience, AgentAccessToken>();
    readonly #minting = new Map<TokenAudience, Promise<AgentAccessToken>>();
    readonly #resources = new Map<TokenAudience, Promise<string>>();
    readonly #io: CliIo;
    readonly #clock: CliClock;
    readonly #fetchImplementation: CliFetch;
    readonly #uninterruptedFetch: CliFetch;

    constructor(stored: StoredPersonCredential, origins: ModemOrigins, dependencies: CliCommandDependencies) {
        this.apiUrl = origins.apiUrl;
        this.appUrl = origins.appUrl;
        this.mcpUrl = origins.mcpUrl;
        this.#io = dependencies.io;
        this.#clock = dependencies.clock ?? SYSTEM_CLI_CLOCK;
        this.#fetchImplementation = dependencies.fetchImplementation;
        this.#uninterruptedFetch = dependencies.uninterruptedFetch ?? dependencies.fetchImplementation;
        this.#stored = stored;
        this.#organizationId = stored.workos_organization_id;
        this.#rememberSecrets(stored);
    }

    /** The slug of the organization this sign-in acts in, as Modem gave it at sign-in; undefined when that was never recorded. */
    get organizationSlug(): string | undefined {
        return this.#stored.organization?.slug;
    }

    /** Records what Modem calls the sign-in's organization, for commands that link to it without a request. */
    async rememberOrganization(organization: NonNullable<StoredPersonCredential['organization']>): Promise<void> {
        await this.#updateStored({ organization });
    }

    readonly fetch: CliSessionFetch = async (input, init, onAuthenticating) => {
        const url = assertCredentialDestination(input, this);
        const audience: TokenAudience = url.origin === this.mcpUrl.origin && url.pathname === this.mcpUrl.pathname ? 'mcp' : 'api';
        const authenticateAndSend = async (): Promise<Response> => {
            onAuthenticating?.(true);
            const token = await this.#currentAccessToken(audience).catch((cause: unknown) => {
                // A caller that gave up meanwhile is told that, in its own terms, not how authenticating ended.
                init?.signal?.throwIfAborted();
                throw cause;
            });
            onAuthenticating?.(false);
            return this.#send(input, init, token);
        };
        const response = await authenticateAndSend();
        if (response.status !== 401) return response;
        // The token may have been revoked or expired early; one freshly minted token decides.
        void response.body?.cancel().catch(() => undefined);
        this.#accessTokens.delete(audience);
        return authenticateAndSend();
    };

    #send(input: Parameters<CliFetch>[0], init: RequestInit | undefined, token: AgentAccessToken): Promise<Response> {
        const headers = new Headers(init?.headers);
        headers.set('Authorization', `Bearer ${token.accessToken}`);
        return this.#fetchImplementation(input, { ...init, headers, redirect: 'manual' });
    }

    /** The audience's cached token while it has more than a minute left, otherwise a new one; concurrent requests share one mint. */
    async #currentAccessToken(audience: TokenAudience): Promise<AgentAccessToken> {
        const cached = this.#accessTokens.get(audience);
        if (cached !== undefined && !this.#isExpiring(cached.expiresAt)) return cached;
        let minting = this.#minting.get(audience);
        if (minting === undefined) {
            minting = this.#mint(audience).finally(() => this.#minting.delete(audience));
            this.#minting.set(audience, minting);
        }
        return minting;
    }

    /** The resource indicator the audience's tokens are minted with, discovered once per session; a failed discovery is retried. */
    #resource(audience: TokenAudience): Promise<string> {
        let resource = this.#resources.get(audience);
        if (resource === undefined) {
            resource = discoverResourceIndicator(this.#fetchImplementation, audience === 'mcp' ? this.mcpUrl : this.apiUrl);
            resource.catch(() => this.#resources.delete(audience));
            this.#resources.set(audience, resource);
        }
        return resource;
    }

    #isExpiring(expiresAt: number): boolean {
        return expiresAt - this.#clock.now() <= REFRESH_AHEAD_MS;
    }

    /**
     * Exchanges the assertion for an access token. An assertion that says it has expired is refreshed first;
     * one the token endpoint refuses (`invalid_grant`) is refreshed and exchanged again. Only a rotation this
     * session made itself proves the registration is over when its assertion is refused too: an identity adopted
     * from the store may have expired since another process put it there, and is refreshed in its turn.
     */
    async #mint(audience: TokenAudience): Promise<AgentAccessToken> {
        const resource = await this.#resource(audience);
        let rotated = false;
        while (true) {
            const assertionExpiresAt = readAssertionExpiry(this.#stored.assertion);
            if (!rotated && assertionExpiresAt !== undefined && this.#isExpiring(assertionExpiresAt)) {
                rotated = await this.#refresh();
                continue;
            }
            const result = await exchangeAssertion(this.#fetchImplementation, this.#stored.authkit, this.#stored.assertion, resource);
            if (result.outcome === 'granted') {
                await this.#checkOrganization(result);
                this.#accessTokens.set(audience, result);
                if (!this.secrets.includes(result.accessToken)) this.secrets.push(result.accessToken);
                return result;
            }
            if (result.error !== 'invalid_grant') throw createSignInRefused(result.error);
            if (rotated) {
                await this.#endSignIn();
                throw createCredentialAuthRequired('signed_out');
            }
            rotated = await this.#refresh();
        }
    }

    /**
     * The access token is for the organization picked on the claim page. The first one names it and it is
     * stored; a later token for any other organization is refused, so no request goes out under an organization
     * the person did not pick. The sign-in ends with it when it had itself named the first organization; one
     * another process stored since is that process's, and is left alone.
     */
    async #checkOrganization(token: AgentAccessToken): Promise<void> {
        const { organizationId } = token;
        if (organizationId === undefined) {
            throw new CliExit('This sign-in is not for any Modem organization; run `modem auth login --force` and pick one', 2, {
                code: 'CLI_ORGANIZATION_REQUIRED',
                nextStep: createAuthenticationNextStep(SIGN_IN_AGAIN_ARGV),
            });
        }
        this.#organizationId ??= organizationId;
        if (this.#organizationId !== organizationId) {
            if (this.#stored.workos_organization_id === undefined) throw createSwitchedElsewhere();
            await this.#endSignIn();
            throw createOrganizationChanged();
        }
        if (this.#stored.workos_organization_id === undefined) await this.#updateStored({ workos_organization_id: organizationId });
    }

    /**
     * Brings the registration up to date under the cross-process lock, returning whether this session rotated it.
     * The store is re-read once the lock is held: if another process already rotated it, its identity is adopted
     * instead of spending a refresh token AuthKit has retired.
     *
     * AuthKit returns the rotated identity only once, so the store is proven writable before the refresh token is
     * spent, an interrupt does not end the request that spends it, and the store is read again before it is changed.
     */
    async #refresh(): Promise<boolean> {
        const heldRefreshToken = this.#stored.refresh_token;
        const release = await acquireCredentialLock(this.#io, this.#clock);
        try {
            const stored = await this.#readStoredPerson();
            if (stored?.refresh_token !== heldRefreshToken) {
                this.#adopt(stored);
                return false;
            }
            await writeStoredCredential(this.#io, { person: stored });
            return await this.#rotate(stored);
        } finally {
            await release();
        }
    }

    /**
     * Spends `stored`'s refresh token and stores what it returns, if `stored` is still the sign-in on disk. An
     * interrupted command gets this far and stops at its next request.
     */
    async #rotate(stored: StoredPersonCredential): Promise<boolean> {
        const result = await refreshAgentIdentity(this.#uninterruptedFetch, stored.authkit, stored.refresh_token);
        if (result.outcome === 'refused' && result.error !== 'invalid_refresh_token') throw createSignInRefused(result.error);
        const latest = await this.#readStoredPerson();
        const unchanged = latest?.refresh_token === stored.refresh_token;
        if (result.outcome === 'refreshed') {
            if (unchanged) {
                const rotated: StoredPersonCredential = { ...stored, assertion: result.assertion, refresh_token: result.refreshToken };
                await writeStoredCredential(this.#io, { person: rotated });
                this.#adopt(rotated);
                return true;
            }
            // The sign-in was ended or replaced meanwhile, which could only revoke the token just spent.
            await revokeAgentIdentity(this.#uninterruptedFetch, stored.authkit, result.refreshToken).catch(() => undefined);
        } else if (unchanged) {
            await deleteStoredCredential(this.#io);
            throw createCredentialAuthRequired('signed_out');
        }
        this.#adopt(latest);
        return false;
    }

    /** Deletes the stored sign-in because its registration is over, if it is still the one this session holds. */
    async #endSignIn(): Promise<void> {
        await this.#whileStored(() => deleteStoredCredential(this.#io));
    }

    /** Adds what was learned about the sign-in's organization to the stored record. */
    async #updateStored(facts: Pick<StoredPersonCredential, 'workos_organization_id' | 'organization'>): Promise<void> {
        await this.#whileStored(async (stored) => {
            const updated: StoredPersonCredential = { ...stored, ...facts };
            await writeStoredCredential(this.#io, { person: updated });
            this.#adopt(updated);
        });
    }

    /** Runs `change` under the lock, unless another process has rotated, replaced or ended this session's sign-in. */
    async #whileStored<Result>(change: (stored: StoredPersonCredential) => Promise<Result>): Promise<void> {
        const release = await acquireCredentialLock(this.#io, this.#clock);
        try {
            const stored = await this.#readStoredPerson();
            if (stored?.refresh_token === this.#stored.refresh_token) await change(stored);
        } finally {
            await release();
        }
    }

    /** Continues with the sign-in found in the store, refusing one that is gone or acts in another organization. */
    #adopt(stored: StoredPersonCredential | undefined): void {
        if (stored === undefined) throw createCredentialAuthRequired('signed_out');
        const organizationId = stored.workos_organization_id;
        if (organizationId !== undefined && this.#organizationId !== undefined && organizationId !== this.#organizationId) {
            throw createSwitchedElsewhere();
        }
        this.#stored = stored;
        this.#rememberSecrets(stored);
    }

    #rememberSecrets(stored: StoredPersonCredential): void {
        for (const secret of [stored.assertion, stored.refresh_token]) {
            if (!this.secrets.includes(secret)) this.secrets.push(secret);
        }
    }

    /** Reads the stored registration for this deployment and issuer, or undefined when it is gone or replaced. */
    async #readStoredPerson(): Promise<StoredPersonCredential | undefined> {
        const result = await readStoredCredential(this.#io);
        if (result.status !== 'ok' || !('person' in result.credential)) return undefined;
        const person = result.credential.person;
        return isSignInFor(person, this) && person.authkit.issuer === this.#stored.authkit.issuer ? person : undefined;
    }
}

/**
 * Resolves the credential one command runs with: `MODEM_API_KEY` first (CI), then the active profile's
 * stored sign-in. A file CLI 0.2.x left holding an org API key is refused with the sign-in that replaces it;
 * its key is never sent.
 */
export async function resolveCliSession(dependencies: CliCommandDependencies): Promise<CliSession> {
    const { io } = dependencies;
    const origins = resolveModemOrigins(io);
    const environmentKey = io.env[MODEM_API_KEY_ENVIRONMENT_VARIABLE]?.trim();
    if (environmentKey) {
        if (!modemApiKeySchema.safeParse(environmentKey).success) {
            throw new CliExit(`${MODEM_API_KEY_ENVIRONMENT_VARIABLE} is not a modem_-prefixed API key`, 2, {
                code: 'CLI_AUTH_REQUIRED',
                safeDetails: { reason: 'invalid', source: 'environment' },
            });
        }
        return new ApiKeyCliSession(environmentKey, origins, dependencies.fetchImplementation);
    }

    const result = await readStoredCredential(io);
    if (result.status === 'error') throw createCredentialAuthRequired(result.reason);
    if ('api_key' in result.credential) throw createCredentialAuthRequired('legacy_api_key');
    const stored = result.credential.person;
    if (!isSignInFor(stored, origins)) throw createCredentialAuthRequired('other_origin');
    // A sign-in is keyed by issuer too: with MODEM_AUTHKIT_DOMAIN naming another AuthKit, it is not this sign-in.
    const issuer = parseAuthkitDomain(io.env[MODEM_AUTHKIT_DOMAIN_ENVIRONMENT_VARIABLE]);
    if (issuer !== undefined && issuer.origin !== stored.authkit.issuer) throw createCredentialAuthRequired('other_origin');
    return new PersonCliSession(stored, origins, dependencies);
}

/** A claim just completed: where it was made and the identity AuthKit returned once. */
export interface PersonSignIn {
    readonly authkit: AuthkitEndpoints;
    readonly email: string;
    readonly identity: AgentIdentity;
}

/** The session a new sign-in runs with, and the sign-in it replaced, whose registration is still to be revoked. */
export interface StoredSignIn {
    readonly session: PersonCliSession;
    readonly replaced: StoredPersonCredential | undefined;
}

/** Stores a just-completed claim, replacing whatever credential was there, under the refresh lock. */
export async function storePersonSignIn(
    dependencies: CliCommandDependencies,
    origins: ModemOrigins,
    signIn: PersonSignIn,
): Promise<StoredSignIn> {
    const { io } = dependencies;
    const stored: StoredPersonCredential = {
        ...describeSignInOrigins(origins),
        authkit: { ...signIn.authkit },
        email: signIn.email,
        assertion: signIn.identity.assertion,
        refresh_token: signIn.identity.refreshToken,
    };
    const release = await acquireCredentialLock(io, dependencies.clock ?? SYSTEM_CLI_CLOCK);
    try {
        // Read under the lock: a refresh finishing now would leave an earlier reading with a retired token.
        const previous = await readCredentialToEnd(io);
        await writeStoredCredential(io, { person: stored });
        const replaced = previous !== undefined && 'person' in previous ? previous.person : undefined;
        return { session: new PersonCliSession(stored, origins, dependencies), replaced };
    } finally {
        await release();
    }
}

/**
 * Refuses to attach a credential to a request for any origin but this deployment's API or MCP endpoint. Every
 * authenticated request goes through a session's `fetch`, so this is the one place a bug or a server-supplied URL
 * could otherwise carry a token somewhere it does not belong. Returns the parsed URL.
 */
function assertCredentialDestination(input: Parameters<CliFetch>[0], origins: ModemOrigins): URL {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    if (url.origin === origins.apiUrl.origin || url.origin === origins.mcpUrl.origin) return url;
    throw new CliExit('Refusing to send Modem credentials to an origin outside this deployment', 1, {
        code: 'CLI_CREDENTIAL_DESTINATION_REFUSED',
        safeDetails: { origin: url.origin },
    });
}

/** The stored sign-in now acts in another organization than this command started in; it was not used or changed. */
function createSwitchedElsewhere(): CliExit {
    return new CliExit(
        'The stored sign-in was switched to another organization while this command was running, so the command stopped; run it again to act in the new one',
        2,
        { code: 'CLI_ORGANIZATION_CHANGED', nextStep: { action: 'check_status', argv: ['modem', 'auth', 'status'] } },
    );
}

/** A refresh answered with a token for another organization than the one the person chose; nothing was adopted. */
function createOrganizationChanged(): CliExit {
    return new CliExit(
        'Your Modem sign-in now belongs to a different organization than the one you chose; run `modem auth login --force` to choose again',
        2,
        { code: 'CLI_ORGANIZATION_CHANGED', nextStep: createAuthenticationNextStep(SIGN_IN_AGAIN_ARGV) },
    );
}

/** AuthKit refused the registration for a reason signing in again does not obviously fix. */
function createSignInRefused(error: string): CliExit {
    return new CliExit('The sign-in server refused the stored sign-in; run `modem auth login --force`', 2, {
        code: 'CLI_SIGN_IN_REFUSED',
        safeDetails: { error },
        nextStep: createAuthenticationNextStep(SIGN_IN_AGAIN_ARGV),
    });
}
