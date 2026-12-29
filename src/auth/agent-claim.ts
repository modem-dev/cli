import { detectAgentHost } from '../core/agent-environment.ts';
import { SYSTEM_CLI_CLOCK } from '../core/cli-clock.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createAuthenticationNextStep, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { isOnboardingTelemetryEnabled, reserveOnboardingRunId } from '../telemetry/onboarding-telemetry.ts';
import {
    completeClaim,
    discoverAuthkitEndpoints,
    MODEM_AUTHKIT_DOMAIN_ENVIRONMENT_VARIABLE,
    mintClaimAttempt,
    parseAuthkitDomain,
    registerServiceAuth,
    type AgentAuthRefusal,
    type AgentIdentity,
    type AuthkitEndpoints,
} from './agent-registration.ts';
import { describeSignInOrigins, isSafeEndpointUrl, isSignInFor, type ModemOrigins } from './cli-config.ts';
import {
    assertCredentialStoreWritable,
    deletePendingLogin,
    listOtherProfilesWithPendingLogin,
    readPendingLogin,
    writePendingLogin,
    type PendingLogin,
} from './credential-store.ts';
import { getActiveProfile, PROFILE_FLAG } from './profile-context.ts';

/** A claim attempt (one link and the code it shows) lasts five minutes; the claim token outlives it. */
const CLAIM_ATTEMPT_LIFETIME_MS = 5 * 60_000;
/** The command that finishes the one sign-in waiting for its code; `<code>` is what the claim page showed. */
export const LOGIN_RESUME_ARGV: readonly string[] = ['modem', 'auth', 'login', '--resume', '--code', '<code>'];
/** Bound on an email address, as RFC 5321 bounds a path. */
const MAX_EMAIL_LENGTH = 254;

/** Claim errors after which the claim token is worthless: the pending sign-in is deleted and a new one starts. */
const TERMINAL_CLAIM_ERRORS: ReadonlySet<string> = new Set([
    'claim_expired',
    'claim_revoked',
    'already_claimed',
    'claim_denied',
    'invalid_claim_token',
]);

/** A sign-in waiting for the person: the link to open and how to finish. It never carries the claim token. */
export interface PendingSignIn {
    readonly status: 'pending';
    /** The claim page. The person signs in, picks an organization, approves, and is shown a code. */
    readonly verification_url: string;
    readonly email: string;
    /** When this link lapses; `--resume` mints a new one after that. */
    readonly expires_at: string;
    /** What the sign-in waits for: the code, or the person picking an organization on the page again. */
    readonly waiting_for: 'code' | 'approval' | 'organization_selection';
    readonly resume_argv: readonly string[];
    readonly browser_opened?: boolean;
}

/** What one attempt to redeem a code concluded. */
export type ClaimCompletion =
    | { readonly status: 'claimed'; readonly authkit: AuthkitEndpoints; readonly email: string; readonly identity: AgentIdentity }
    | { readonly status: 'retry'; readonly reason: 'invalid_user_code' | 'claim_not_confirmed' }
    | { readonly status: 'pending'; readonly pendingLogin: PendingLogin; readonly waitingFor: PendingSignIn['waiting_for'] };

/** Checks an email address enough to catch a typo before spending one of the five registrations an hour allows. */
export function parseLoginEmail(value: string): string {
    const email = value.trim();
    if (email.length > MAX_EMAIL_LENGTH || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
        throw new CliExit('That is not an email address; pass the one you use for Modem, or want to sign up with', 3, {
            code: 'CLI_LOGIN_EMAIL_INVALID',
            nextStep: createAuthenticationNextStep(['--email', '<email>']),
        });
    }
    return email;
}

/**
 * Registers with AuthKit for `email` (`service_auth`) and stores the claim as the one pending sign-in,
 * replacing any earlier one. The claim token goes only into the private pending-login file, which is proven
 * writable before one of the few registrations an hour allows is spent.
 */
export async function startAgentClaim(dependencies: CliCommandDependencies, origins: ModemOrigins, email: string): Promise<PendingLogin> {
    await assertCredentialStoreWritable(dependencies.io);
    const authkit = await discoverAuthkitEndpoints(dependencies.fetchImplementation, dependencies.io, origins);
    const registration = await registerServiceAuth(dependencies.fetchImplementation, authkit, email);
    if (registration.outcome === 'refused') throw createRegistrationRefused(registration);
    let verificationUri = registration.verificationUri;
    if (verificationUri === undefined) {
        const attempt = await mintClaimAttempt(dependencies.fetchImplementation, authkit, registration.claimToken, email);
        if (attempt.outcome === 'refused') throw createClaimRefused(attempt);
        verificationUri = attempt.verificationUri;
    }
    const pendingLogin: PendingLogin = {
        ...describeSignInOrigins(origins),
        authkit: { ...authkit },
        email,
        claim_token: registration.claimToken,
        verification_url: await withSignupAttribution(dependencies, parseVerificationUrl(verificationUri), origins.appUrl.origin),
        attempt_expires_at: (dependencies.clock ?? SYSTEM_CLI_CLOCK).now() + CLAIM_ATTEMPT_LIFETIME_MS,
    };
    await writePendingLogin(dependencies.io, pendingLogin);
    return pendingLogin;
}

/** Mints a new attempt for a stored claim, after the last link lapsed, and stores its link. */
export async function renewAgentClaim(dependencies: CliCommandDependencies, pendingLogin: PendingLogin): Promise<PendingLogin> {
    const attempt = await mintClaimAttempt(
        dependencies.fetchImplementation,
        pendingLogin.authkit,
        pendingLogin.claim_token,
        pendingLogin.email,
    );
    if (attempt.outcome === 'refused') {
        if (TERMINAL_CLAIM_ERRORS.has(attempt.error)) await deletePendingLogin(dependencies.io);
        throw createClaimRefused(attempt);
    }
    const renewed: PendingLogin = {
        ...pendingLogin,
        verification_url: await withSignupAttribution(dependencies, parseVerificationUrl(attempt.verificationUri), pendingLogin.app_origin),
        attempt_expires_at: (dependencies.clock ?? SYSTEM_CLI_CLOCK).now() + CLAIM_ATTEMPT_LIFETIME_MS,
    };
    await writePendingLogin(dependencies.io, renewed);
    return renewed;
}

/** True when the pending sign-in's link has lapsed and a new one must be minted before asking for a code. */
export function isClaimAttemptExpired(dependencies: CliCommandDependencies, pendingLogin: PendingLogin): boolean {
    return (dependencies.clock ?? SYSTEM_CLI_CLOCK).now() >= pendingLogin.attempt_expires_at;
}

/**
 * Redeems `userCode`. A lapsed code mints a new link and reports the sign-in pending; a wrong code or one
 * the person has not approved yet asks the caller to retry; a claim that can no longer complete is deleted.
 * A redeemed claim is left for the caller, which stores the identity AuthKit returned once and then deletes the claim.
 */
export async function completeAgentClaim(
    dependencies: CliCommandDependencies,
    pendingLogin: PendingLogin,
    userCode: string,
): Promise<ClaimCompletion> {
    const result = await completeClaim(dependencies.fetchImplementation, pendingLogin.authkit, pendingLogin.claim_token, userCode.trim());
    if (result.outcome === 'claimed') {
        return {
            status: 'claimed',
            authkit: pendingLogin.authkit,
            email: pendingLogin.email,
            identity: { assertion: result.assertion, refreshToken: result.refreshToken },
        };
    }
    switch (result.error) {
        case 'invalid_user_code':
        case 'claim_not_confirmed':
            return { status: 'retry', reason: result.error };
        case 'user_code_expired':
            return { status: 'pending', pendingLogin: await renewAgentClaim(dependencies, pendingLogin), waitingFor: 'code' };
        case 'organization_selection_required':
        case 'stale_organization_selection':
            return { status: 'pending', pendingLogin, waitingFor: 'organization_selection' };
        default:
            if (TERMINAL_CLAIM_ERRORS.has(result.error)) await deletePendingLogin(dependencies.io);
            throw createClaimRefused(result);
    }
}

/**
 * Loads the pending sign-in, or fails with the command that starts a new one. One started against another
 * deployment or AuthKit is not resumed: finishing it would send its token to an address it was not made for.
 */
export async function readResumableLogin(io: CliIo, origins: ModemOrigins): Promise<PendingLogin> {
    const pendingLogin = await readPendingLogin(io);
    const issuer = parseAuthkitDomain(io.env[MODEM_AUTHKIT_DOMAIN_ENVIRONMENT_VARIABLE]);
    const isResumable =
        pendingLogin !== undefined &&
        isSignInFor(pendingLogin, origins) &&
        (issuer === undefined || issuer.origin === pendingLogin.authkit.issuer);
    if (!isResumable) {
        const [otherProfile] = await listOtherProfilesWithPendingLogin(io);
        if (otherProfile !== undefined) {
            // The sign-in was started under another profile; the resume command has to name it to find it.
            const resumeArgv = ['modem', PROFILE_FLAG, otherProfile, ...LOGIN_RESUME_ARGV.slice(1)];
            throw new CliExit(
                `No Modem sign-in is in progress in profile ${getActiveProfile(io).name}, but one is in profile ${otherProfile}; resume it with \`${resumeArgv.join(' ')}\``,
                3,
                {
                    code: 'CLI_LOGIN_RESUME_OTHER_PROFILE',
                    safeDetails: { profile: getActiveProfile(io).name, pending_profile: otherProfile },
                    nextStep: { action: 'resume', argv: resumeArgv },
                },
            );
        }
        const message =
            pendingLogin === undefined
                ? 'No Modem sign-in is in progress; start one with `modem auth login`'
                : 'The sign-in in progress was started against a different Modem deployment than this command addresses; start a new one with `modem auth login`';
        throw new CliExit(message, 3, {
            code: 'CLI_LOGIN_RESUME_UNKNOWN',
            nextStep: createAuthenticationNextStep(['--no-wait']),
        });
    }
    return pendingLogin;
}

/** The pending sign-in as callers see it: everything needed to relay and finish, nothing that redeems it. */
export function describePendingSignIn(
    pendingLogin: PendingLogin,
    waitingFor: PendingSignIn['waiting_for'] = 'code',
    browserOpened?: boolean,
): PendingSignIn {
    const payload: PendingSignIn = {
        status: 'pending',
        verification_url: pendingLogin.verification_url,
        email: pendingLogin.email,
        expires_at: new Date(pendingLogin.attempt_expires_at).toISOString(),
        waiting_for: waitingFor,
        resume_argv: LOGIN_RESUME_ARGV,
    };
    return browserOpened === undefined ? payload : { ...payload, browser_opened: browserOpened };
}

/**
 * Tells the person where to approve the sign-in, on stderr, before anything blocks.
 *
 * stderr is where progress goes in every output format, so an agent can relay the link while stdout stays
 * reserved for the one result.
 */
export function announcePendingSignIn(io: CliIo, pending: PendingSignIn): void {
    const step =
        pending.waiting_for === 'organization_selection'
            ? 'Open this link again and pick the organization the CLI should act in:'
            : 'Open this link to sign in to Modem or create an account, then pick an organization and approve:';
    io.writeStderr(
        `${step}\n  ${renderTerminalSafeText(pending.verification_url)}\n` +
            `The page then shows a code; enter it here, or give it to your agent. The link expires at ${pending.expires_at}.\n`,
    );
}

/**
 * The claim link, saying where it came from so a Modem account created from it counts as a CLI signup: fixed
 * `utm_source`, `utm_medium` and `utm_campaign`, `utm_content` (the detected coding agent, or `terminal`), `agent_host`
 * when one is detected, the setup journey's `run_id` (the one its onboarding events carry) and the CLI version. Added
 * after AuthKit's own parameters, which are left as they are, and only when the link is Modem's own claim page and
 * telemetry is on: a page on another origin, AuthKit's for one, is given nothing. Nothing added names the person,
 * their machine or their files.
 */
async function withSignupAttribution(dependencies: CliCommandDependencies, link: URL, appOrigin: string): Promise<string> {
    if (link.origin !== appOrigin || !isOnboardingTelemetryEnabled(dependencies.io)) return link.toString();
    const agentHost = detectAgentHost(dependencies.io);
    const runId = await reserveOnboardingRunId(dependencies);
    link.searchParams.set('utm_source', 'modem_cli');
    link.searchParams.set('utm_medium', 'cli');
    link.searchParams.set('utm_campaign', 'agent_sign_in');
    link.searchParams.set('utm_content', agentHost ?? 'terminal');
    if (agentHost !== undefined) link.searchParams.set('agent_host', agentHost);
    if (runId !== undefined) link.searchParams.set('run_id', runId);
    link.searchParams.set('cli_version', MODEM_CLI_VERSION);
    return link.toString();
}

/** The claim page AuthKit named, refused unless it is a web URL a token could safely be opened at. */
function parseVerificationUrl(value: string): URL {
    let url: URL;
    let origin: URL;
    try {
        url = new URL(value);
        // A URL with no web origin (`javascript:`, `data:`) reports the string "null", which does not parse.
        origin = new URL(url.origin);
    } catch {
        throw createUnusableLink();
    }
    if (url.username !== '' || url.password !== '' || !isSafeEndpointUrl(origin)) throw createUnusableLink();
    return url;
}

function createUnusableLink(): CliExit {
    return new CliExit('The sign-in server returned an unusable sign-in link', 1, { code: 'CLI_SIGN_IN_FAILED' });
}

function createRegistrationRefused(refusal: AgentAuthRefusal): CliExit {
    if (refusal.error === 'invalid_login_hint') {
        return new CliExit('Modem cannot sign in that email address; check it and try again', 3, {
            code: 'CLI_LOGIN_EMAIL_INVALID',
            nextStep: createAuthenticationNextStep(['--email', '<email>']),
        });
    }
    return new CliExit('Sign-in could not be started', 1, { code: 'CLI_SIGN_IN_FAILED', safeDetails: { error: refusal.error } });
}

/** Maps a refusal of a claim or an attempt onto a stable failure. */
function createClaimRefused(refusal: AgentAuthRefusal): CliExit {
    const startAgain: CliNextStep = createAuthenticationNextStep();
    switch (refusal.error) {
        case 'claim_expired':
        case 'claim_revoked':
        case 'invalid_claim_token':
            return new CliExit('The sign-in expired before it was finished; start a new sign-in', 2, {
                code: 'CLI_LOGIN_EXPIRED',
                safeDetails: { error: refusal.error },
                nextStep: startAgain,
            });
        case 'claim_denied':
            return new CliExit('The sign-in was denied on the claim page', 2, { code: 'CLI_LOGIN_DENIED', nextStep: startAgain });
        case 'already_claimed':
            return new CliExit('This sign-in was already completed elsewhere; start a new one', 2, {
                code: 'CLI_LOGIN_ALREADY_CLAIMED',
                nextStep: startAgain,
            });
        case 'too_many_attempts':
            return new CliExit('Too many sign-in links were made for this sign-in; wait a few minutes, then resume', 5, {
                code: 'CLI_LOGIN_TOO_MANY_ATTEMPTS',
                retryable: true,
                nextStep: { action: 'resume', argv: LOGIN_RESUME_ARGV },
            });
        case 'invalid_login_hint':
            return createRegistrationRefused(refusal);
        default:
            return new CliExit('The sign-in server refused the sign-in', 1, {
                code: 'CLI_SIGN_IN_FAILED',
                safeDetails: { error: refusal.error },
            });
    }
}
