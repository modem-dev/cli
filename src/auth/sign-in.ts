import { canOpenBrowserForCaller, openInBrowser } from '../core/browser-open.ts';
import { SYSTEM_CLI_CLOCK } from '../core/cli-clock.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createAppliedLocalStateOutputFailure, createAuthenticationNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { renderArgv, renderNextCommand } from '../output/text-render.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { recordOnboardingEvent } from '../telemetry/onboarding-telemetry.ts';
import {
    announcePendingSignIn,
    completeAgentClaim,
    describePendingSignIn,
    isClaimAttemptExpired,
    LOGIN_RESUME_ARGV,
    parseLoginEmail,
    readResumableLogin,
    renewAgentClaim,
    startAgentClaim,
    type ClaimCompletion,
    type PendingSignIn,
} from './agent-claim.ts';
import { revokeAgentIdentity } from './agent-registration.ts';
import { resolveModemOrigins, type ModemOrigins } from './cli-config.ts';
import { MODEM_API_KEY_ENVIRONMENT_VARIABLE, PersonCliSession, resolveCliSession, storePersonSignIn } from './cli-session.ts';
import { deletePendingLogin, readStoredCredential, type PendingLogin, type StoredPersonCredential } from './credential-store.ts';
import { readSignedInIdentity, type SignedInIdentity } from './organization-binding.ts';
import type { ArgvPinner } from './profile-argv.ts';

/** The command that signs in again to choose another organization in the browser. */
export const ORGANIZATION_SWITCH_ARGV: readonly string[] = ['modem', 'org', 'switch'];

/** How one sign-in attempt should behave. */
export interface SignInRequest {
    /** Finish the pending sign-in instead of starting a new one. */
    readonly resume: boolean;
    /** Ask for the code and finish; false returns the link at once. */
    readonly wait: boolean;
    /** Try to open the claim page in a browser when a person is at the terminal. */
    readonly open: boolean;
    /** Start a new sign-in even when a usable one is already stored. */
    readonly force: boolean;
    /** The email to register for; asked for at a terminal when absent. */
    readonly email?: string | undefined;
    /** The code the claim page showed, which finishes the pending sign-in; asked for at a terminal when absent. */
    readonly code?: string | undefined;
    /** Ask for the email and code on stdin even when it is not a terminal, as the interactive setup does. */
    readonly prompt?: boolean;
}

/** A completed sign-in: who signed in and the organization they picked. */
interface SignedInReport extends SignedInIdentity {
    readonly status: 'signed_in';
    /** True when a usable stored sign-in was found and no new one was started. */
    readonly already_signed_in: boolean;
}

/** What one sign-in attempt concluded. `unfinished` marks one the command was asked to finish but could not. */
export type SignInOutcome = SignedInReport | (PendingSignIn & { readonly unfinished?: boolean });

/** How many times a person at a terminal may retype a code that did not match. */
const MAX_CODE_PROMPTS = 3;
/** `claim_not_confirmed`: the page has not recorded the approval yet. Wait this long between retries, this many times. */
const NOT_CONFIRMED_RETRY_MS = 3_000;
const MAX_NOT_CONFIRMED_RETRIES = 10;

/**
 * Signs a person in with WorkOS Agent Registration, or reports the sign-in already stored.
 *
 * A usable stored sign-in is reported as-is unless `force` is set, so re-running a setup step is harmless.
 * Otherwise the CLI registers for the person's email and writes the claim page link to stderr before
 * anything blocks. The person signs in there, picks an organization, approves, and reads back the code the
 * page shows; the sign-in acts in that organization only. The code comes from `code`, or from a prompt when
 * a person is at the terminal; without either the pending sign-in is returned for `--resume` to finish.
 */
export async function signInWithAgentRegistration(dependencies: CliCommandDependencies, request: SignInRequest): Promise<SignInOutcome> {
    const { io } = dependencies;
    const origins = resolveModemOrigins(io);

    let pendingLogin: PendingLogin;
    // A code belongs to the link already shown. A new registration would replace the sign-in that link is for.
    if (request.resume || request.code !== undefined) {
        pendingLogin = await readResumableLogin(io, origins);
        // A passed code is tried first: AuthKit says whether it lapsed. Without one, a lapsed link is replaced.
        if (request.code === undefined && isClaimAttemptExpired(dependencies, pendingLogin)) {
            const lapsed = pendingLogin;
            pendingLogin = await reportingLoginFailure(dependencies, () => renewAgentClaim(dependencies, lapsed));
            await presentLink(dependencies, request, pendingLogin);
            if (!canPromptFor(io, request) || !request.wait) return describePendingSignIn(pendingLogin);
        }
        if (request.code === undefined && !canPromptFor(io, request)) throw createCodeRequired();
    } else {
        if (!request.force) {
            const existing = await readUsableSignIn(dependencies);
            if (existing !== undefined) return { status: 'signed_in', already_signed_in: true, ...existing };
        }
        const email = parseLoginEmail(request.email ?? (await readStoredEmail(io)) ?? (await promptForEmail(io, request)));
        pendingLogin = await reportingLoginFailure(dependencies, () => startAgentClaim(dependencies, origins, email));
        recordOnboardingEvent(dependencies, 'login_started', { no_wait: !request.wait });
        const browserOpened = await presentLink(dependencies, request, pendingLogin);
        if (!request.wait) return describePendingSignIn(pendingLogin, 'code', browserOpened);
    }
    return reportingLoginFailure(dependencies, () => finishWithCode(dependencies, origins, request, pendingLogin));
}

/** Writes the link to stderr, then opens the claim page for a person at the terminal: an opener can hang. */
async function presentLink(dependencies: CliCommandDependencies, request: SignInRequest, pendingLogin: PendingLogin): Promise<boolean> {
    announcePendingSignIn(dependencies.io, describePendingSignIn(pendingLogin));
    return (
        request.open && canOpenBrowserForCaller(dependencies.io) && (await openInBrowser(dependencies.io, pendingLogin.verification_url))
    );
}

/**
 * Redeems the code, asking a person at the terminal for it (again, after a typo) when none was passed.
 * Without a code and without a terminal the sign-in stays pending and `unfinished`.
 */
async function finishWithCode(
    dependencies: CliCommandDependencies,
    origins: ModemOrigins,
    request: SignInRequest,
    initialLogin: PendingLogin,
): Promise<SignInOutcome> {
    const { io } = dependencies;
    const clock = dependencies.clock ?? SYSTEM_CLI_CLOCK;
    const canPrompt = request.code === undefined && canPromptFor(io, request);
    let pendingLogin = initialLogin;
    let code = request.code;
    let prompts = 0;
    let notConfirmedRetries = 0;
    while (true) {
        if (code === undefined) {
            if (!canPrompt || prompts >= MAX_CODE_PROMPTS) return { ...describePendingSignIn(pendingLogin), unfinished: true };
            prompts += 1;
            code = (await io.promptLine('Code shown on the page: '))?.trim() || undefined;
            if (code === undefined) return { ...describePendingSignIn(pendingLogin), unfinished: true };
        }
        const completion = await completeAgentClaim(dependencies, pendingLogin, code);
        if (completion.status === 'claimed') {
            const identity = await storeAndIdentify(dependencies, origins, completion);
            recordOnboardingEvent(dependencies, 'login_completed', { resumed: request.resume || request.code !== undefined });
            return { status: 'signed_in', already_signed_in: false, ...identity };
        }
        if (completion.status === 'pending') {
            pendingLogin = completion.pendingLogin;
            const pending = describePendingSignIn(pendingLogin, completion.waitingFor);
            announcePendingSignIn(io, pending);
            if (!canPrompt || completion.waitingFor !== 'code') return { ...pending, unfinished: true };
            code = undefined;
            continue;
        }
        if (completion.reason === 'claim_not_confirmed') {
            if (!request.wait || notConfirmedRetries >= MAX_NOT_CONFIRMED_RETRIES) {
                return { ...describePendingSignIn(pendingLogin, 'approval'), unfinished: true };
            }
            notConfirmedRetries += 1;
            await clock.sleep(NOT_CONFIRMED_RETRY_MS);
            continue;
        }
        if (!canPrompt) throw createCodeInvalid();
        io.writeStderr('That code does not match the one on the page; try again.\n');
        code = undefined;
    }
}

/** Runs one step of the sign-in; a refusal, an expiry or any other failure is recorded by its code and rethrown. */
async function reportingLoginFailure<Result>(dependencies: CliCommandDependencies, step: () => Promise<Result>): Promise<Result> {
    try {
        return await step();
    } catch (cause) {
        if (cause instanceof CliExit) recordOnboardingEvent(dependencies, 'login_failed', { code: cause.code });
        throw cause;
    }
}

/**
 * Stores a completed claim at once (AuthKit returns its identity only once), deletes the claim token, and reads
 * who the sign-in is for. A failure after storing says the sign-in is kept.
 */
async function storeAndIdentify(
    dependencies: CliCommandDependencies,
    origins: ModemOrigins,
    claimed: Extract<ClaimCompletion, { status: 'claimed' }>,
): Promise<SignedInIdentity> {
    const { session, replaced } = await storePersonSignIn(dependencies, origins, claimed);
    await deletePendingLogin(dependencies.io);
    if (replaced !== undefined) await revokeReplacedSignIn(dependencies, replaced);
    try {
        const identity = await readSignedInIdentity(session);
        await session.rememberOrganization(identity.organization);
        return identity;
    } catch (cause) {
        // The sign-in itself succeeded and is stored; only reading or recording who it is for failed.
        throw createAppliedLocalStateOutputFailure(cause, { local_state_outcome: 'applied', credential_state: 'stored' });
    }
}

/**
 * Ends the registration a new sign-in replaced, so it does not stay usable on the server. The new sign-in is
 * already stored, so a failure here only warns: the old refresh token is gone from this machine either way.
 */
async function revokeReplacedSignIn(dependencies: CliCommandDependencies, replaced: StoredPersonCredential): Promise<void> {
    try {
        await revokeAgentIdentity(dependencies.fetchImplementation, replaced.authkit, replaced.refresh_token);
    } catch {
        dependencies.io.writeStderr('Warning: the sign-in this one replaced could not be revoked on the server.\n');
    }
}

/** The email the stored sign-in was made for, so signing in again (or switching organization) need not ask. */
async function readStoredEmail(io: CliIo): Promise<string | undefined> {
    const result = await readStoredCredential(io);
    return result.status === 'ok' && 'person' in result.credential ? result.credential.person.email : undefined;
}

/** True when a person can be asked: stdin is a terminal, or the caller is the interactive setup reading stdin. */
function canPromptFor(io: CliIo, request: SignInRequest): boolean {
    return io.stdinIsTTY || request.prompt === true;
}

/** Asks a person at the terminal for their email; anywhere else the email has to be passed. */
async function promptForEmail(io: CliIo, request: SignInRequest): Promise<string> {
    const email = canPromptFor(io, request)
        ? (await io.promptLine('Your email (your Modem account, or the one to sign up with): '))?.trim()
        : undefined;
    if (email) return email;
    throw new CliExit('Pass your email, whether or not it has a Modem account yet: `modem auth login --email <email>`', 3, {
        code: 'CLI_LOGIN_EMAIL_REQUIRED',
        nextStep: createAuthenticationNextStep(['--email', '<email>']),
    });
}

function createCodeRequired(): CliExit {
    return new CliExit('Pass the code the sign-in page showed: `modem auth login --resume --code <code>`', 3, {
        code: 'CLI_LOGIN_CODE_REQUIRED',
        nextStep: { action: 'resume', argv: LOGIN_RESUME_ARGV },
    });
}

function createCodeInvalid(): CliExit {
    return new CliExit('That code does not match the one the sign-in page showed; check it and resume', 3, {
        code: 'CLI_LOGIN_CODE_INVALID',
        nextStep: { action: 'resume', argv: LOGIN_RESUME_ARGV },
    });
}

/** The stored person sign-in's identity, or undefined when there is none or the API no longer accepts it. */
async function readUsableSignIn(dependencies: CliCommandDependencies): Promise<SignedInIdentity | undefined> {
    // An org API key in the environment authenticates commands but is not a person; signing in still makes sense.
    if (dependencies.io.env[MODEM_API_KEY_ENVIRONMENT_VARIABLE]?.trim()) return undefined;
    try {
        const session = await resolveCliSession(dependencies);
        if (!(session instanceof PersonCliSession)) return undefined;
        return await readSignedInIdentity(session);
    } catch (cause) {
        // Exit code 2 is "no usable credential": exactly the case a new sign-in repairs.
        if (cause instanceof CliExit && cause.exitCode === 2) return undefined;
        throw cause;
    }
}

/** Renders who is signed in, the organization requests act in, and how to change it. */
export function renderIdentityText(identity: SignedInIdentity, pin: ArgvPinner = (argv) => argv): string {
    // Names come from the server; each stays on the line this CLI composes for it.
    return [
        renderTerminalSafeText(`Signed in as ${identity.person.name} <${identity.person.email}>`),
        renderTerminalSafeText(`Organization: ${identity.organization.name} (${identity.organization.slug}), role ${identity.role}`),
        `To work in another organization, run: ${renderArgv(pin(ORGANIZATION_SWITCH_ARGV))}`,
    ].join('\n');
}

/** Renders a pending sign-in for a terminal: where to approve it and how to finish. */
export function renderPendingSignInText(pending: PendingSignIn): string {
    const step =
        pending.waiting_for === 'organization_selection'
            ? 'Sign-in is waiting for an organization to be picked.'
            : pending.waiting_for === 'approval'
              ? 'Sign-in is waiting for approval on the page.'
              : 'Sign-in is waiting for the code.';
    return [
        step,
        `Open: ${renderTerminalSafeText(pending.verification_url)}`,
        `Expires: ${pending.expires_at}`,
        renderNextCommand(pending.resume_argv),
    ].join('\n');
}
