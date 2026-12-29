import { type Command, InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { LOGIN_RESUME_ARGV, type PendingSignIn } from '../auth/agent-claim.ts';
import { revokeAgentIdentity } from '../auth/agent-registration.ts';
import { MODEM_API_KEY_ENVIRONMENT_VARIABLE, PersonCliSession, resolveCliSession } from '../auth/cli-session.ts';
import {
    acquireCredentialLock,
    deletePendingLogin,
    deleteStoredCredential,
    readCredentialToEnd,
    readStoredCredential,
    type StoredPersonCredential,
} from '../auth/credential-store.ts';
import { readSignedInIdentity, resolveCredentialOrganization } from '../auth/organization-binding.ts';
import { renderIdentityText, renderPendingSignInText, signInWithAgentRegistration, type SignInRequest } from '../auth/sign-in.ts';
import { SYSTEM_CLI_CLOCK } from '../core/cli-clock.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createAppliedLocalStateOutputFailure } from '../core/cli-errors.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';

/** The options `auth login` and `org switch` share. */
export interface SignInCommandOptions extends CommandOutputOptions {
    readonly open: boolean;
    readonly wait: boolean;
    readonly email?: string;
}

interface AuthLoginOptions extends SignInCommandOptions {
    readonly resume?: boolean;
    readonly force?: boolean;
    readonly code?: string;
}

interface AuthLogoutOptions extends CommandOutputOptions {
    readonly local?: boolean;
}

/** Why a sign-in could not finish, for a person reading the failure. */
const PENDING_MESSAGES = {
    code: 'The sign-in is waiting for the code the page shows; open the link, approve, then resume with the code',
    approval: 'The sign-in has not been approved yet; approve it on the page, then resume with the code',
    organization_selection: 'The sign-in needs an organization; open the link again, pick one, then resume with the code',
} as const;

/** What logout did. */
interface LogoutPayload {
    /** Whether a stored credential was present and removed. */
    readonly removed: boolean;
    /** Whether AuthKit ended the registration: false only with `--local`, which deletes a sign-in without asking it to. */
    readonly revoked?: boolean;
    /**
     * The removed file held an org API key from CLI 0.2.x. Deleting the file does not revoke the key; that is
     * done in the dashboard.
     */
    readonly api_key_still_valid?: boolean;
    /** `MODEM_API_KEY` is still set, so later commands keep authenticating with it. */
    readonly environment_api_key_active?: boolean;
}

/** Registers person sign-in, sign-in status, and logout. */
export function registerAuthCommands(program: Command, dependencies: CliCommandDependencies): void {
    const authCommand = program.command('auth').description('Sign in to Modem, check the sign-in, or sign out');
    authCommand.action(() => authCommand.outputHelp());

    addCommandOutputOptions(
        addSignInOptions(
            authCommand
                .command('login')
                .description('Sign in through the browser: the person approves on the Modem page and reads back a code'),
            'finish with --resume --code',
        )
            .option('--resume', 'finish the sign-in waiting for its code instead of starting a new one')
            .option('--code <code>', 'the code the sign-in page showed; finishes the sign-in waiting for it, as --resume does')
            .option('--force', 'start a new sign-in even when one is already stored')
            .addHelpText(
                'after',
                `
The link is written to stderr before the command waits. The person opens it, signs in to Modem
(creating an organization if they have none), picks the organization the CLI acts in, approves,
and reads back the code the page shows. An agent that cannot type into a prompt uses the split form:
  modem auth login --email <email> --no-wait --json    # returns verification_url and resume_argv
  modem auth login --resume --code <code> --json        # finishes the sign-in with the code
A link lasts five minutes; --resume without a code after that prints a new one.
`,
            ),
    ).action(async (options: AuthLoginOptions) => {
        await executeSignIn(
            {
                resume: options.resume === true,
                wait: options.wait,
                open: options.open,
                force: options.force === true,
                email: options.email,
                code: options.code,
            },
            'auth.login',
            options,
            dependencies,
        );
    });

    addCommandOutputOptions(
        authCommand.command('status').description('Show who is signed in and which organization requests act in'),
    ).action(async (options: CommandOutputOptions) => {
        await executeAuthStatus(options, dependencies);
    });

    addCommandOutputOptions(
        authCommand
            .command('logout')
            .description('End the stored sign-in on the server and delete it from this machine')
            .option('--local', 'only delete it from this machine; it stays valid on the server until it expires'),
    ).action(async (options: AuthLogoutOptions) => {
        await executeAuthLogout(options, dependencies);
    });
}

/** Adds the email, browser and wait options a sign-in takes. */
export function addSignInOptions(command: Command, noWaitNote: string): Command {
    return command
        .option('--email <email>', 'your Modem email, or the one to sign up with (asked for at a terminal)')
        .option('--no-open', 'print the sign-in link instead of also opening a browser')
        .option('--no-wait', `return the link immediately instead of asking for the code; ${noWaitNote}`);
}

/** Signs in, or reports the sign-in as pending: exit 0 when that was asked for (`--no-wait`), exit 6 when it could not finish. */
export async function executeSignIn(
    request: SignInRequest,
    operationId: string,
    options: CommandOutputOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const outcome = await signInWithAgentRegistration(dependencies, request);
    if (outcome.status === 'pending' && outcome.unfinished === true) throw createLoginPending(outcome);
    try {
        if (outcome.status === 'pending') {
            await writeCommandResult(dependencies.io, { operationId, payload: outcome, renderText: renderPendingSignInText }, options);
        } else {
            await writeCommandResult(dependencies.io, { operationId, payload: outcome, renderText: renderIdentityText }, options);
        }
    } catch (cause) {
        if (outcome.status === 'pending') throw cause;
        throw createAppliedLocalStateOutputFailure(cause, { local_state_outcome: 'applied', credential_state: 'stored' });
    }
}

/** A sign-in that could not finish here: exit 6 with what a pending result carries and the command that resumes it. */
export function createLoginPending(pending: PendingSignIn): CliExit {
    return new CliExit(PENDING_MESSAGES[pending.waiting_for], 6, {
        code: 'CLI_LOGIN_PENDING',
        retryable: true,
        safeDetails: {
            verification_url: pending.verification_url,
            email: pending.email,
            expires_at: pending.expires_at,
            waiting_for: pending.waiting_for,
            resume_argv: pending.resume_argv,
        },
        nextStep: { action: 'resume', argv: LOGIN_RESUME_ARGV },
    });
}

/** Reports who is signed in and the organization requests act in. */
async function executeAuthStatus(options: CommandOutputOptions, dependencies: CliCommandDependencies): Promise<void> {
    const session = await resolveCliSession(dependencies);
    if (session instanceof PersonCliSession) {
        const identity = await readSignedInIdentity(session);
        await writeCommandResult(
            dependencies.io,
            {
                operationId: 'auth.status',
                payload: { credential: { kind: 'person', source: session.source }, ...identity },
                renderText: renderIdentityText,
            },
            options,
        );
        return;
    }
    const identity = await resolveCredentialOrganization(session);
    await writeCommandResult(
        dependencies.io,
        {
            operationId: 'auth.status',
            payload: {
                credential: { kind: 'api_key', source: session.source },
                person: null,
                organization: identity.organization,
                role: null,
            },
            renderText: (payload) =>
                `Authenticated with an org API key (${MODEM_API_KEY_ENVIRONMENT_VARIABLE})\nOrganization: ${payload.organization.name} (${payload.organization.slug})`,
        },
        options,
    );
}

/**
 * Revokes a person's registration at the AuthKit issuer that made it, then deletes the stored sign-in and any
 * pending one. The sign-in is deleted only once AuthKit answers 200; when it cannot be reached the command
 * fails and keeps the sign-in, so it can be retried rather than left alive on the server with no local trace.
 * `--local` accepts that trace being lost, for when the server will never answer.
 */
async function executeAuthLogout(options: AuthLogoutOptions, dependencies: CliCommandDependencies): Promise<void> {
    const { io } = dependencies;
    let payload = await endStoredSignIn(options, dependencies);
    await deletePendingLogin(io);
    if (io.env[MODEM_API_KEY_ENVIRONMENT_VARIABLE]?.trim()) payload = { ...payload, environment_api_key_active: true };
    try {
        await writeCommandResult(io, { operationId: 'auth.logout', payload, renderText: renderLogoutText }, options);
    } catch (cause) {
        throw createAppliedLocalStateOutputFailure(cause, { local_state_outcome: 'applied', credential_state: 'absent' });
    }
}

/**
 * Ends and deletes the stored credential under the refresh lock, so another command cannot rotate the
 * registration between the read and the delete and leave it signed in.
 */
async function endStoredSignIn(options: AuthLogoutOptions, dependencies: CliCommandDependencies): Promise<LogoutPayload> {
    const { io } = dependencies;
    const present = await readStoredCredential(io);
    if (present.status === 'error' && present.reason === 'missing') return { removed: false };
    const release = await acquireCredentialLock(io, dependencies.clock ?? SYSTEM_CLI_CLOCK);
    try {
        const stored = await readCredentialToEnd(io);
        if (stored === undefined) return { removed: await deleteStoredCredential(io) };
        if ('api_key' in stored) return { removed: await deleteStoredCredential(io), api_key_still_valid: true };
        if (options.local !== true) await revokeStoredSignIn(stored.person, dependencies);
        return { removed: await deleteStoredCredential(io), revoked: options.local !== true };
    } finally {
        await release();
    }
}

async function revokeStoredSignIn(person: StoredPersonCredential, dependencies: CliCommandDependencies): Promise<void> {
    try {
        await revokeAgentIdentity(dependencies.fetchImplementation, person.authkit, person.refresh_token);
    } catch (cause) {
        throw new CliExit(
            'The sign-in could not be revoked, so it was kept on this machine; try `modem auth logout` again, or delete it without revoking it with `modem auth logout --local`',
            1,
            {
                code: 'CLI_SIGN_OUT_FAILED',
                retryable: true,
                nextStep: { action: 'sign_out', argv: ['modem', 'auth', 'logout'] },
                cause,
            },
        );
    }
}

function renderLogoutText(payload: LogoutPayload): string {
    const lines = [
        payload.revoked === true
            ? 'Signed out; the sign-in was revoked and removed from this machine.'
            : payload.removed
              ? 'Signed out; the stored credential was removed from this machine.'
              : 'No stored sign-in was found.',
    ];
    if (payload.revoked === false) lines.push('It was not revoked, so it stays valid on the server until it expires.');
    if (payload.api_key_still_valid === true) {
        lines.push('The removed file held an API key, which is still valid; revoke it in the dashboard if it is no longer needed.');
    }
    if (payload.environment_api_key_active === true) {
        lines.push(`${MODEM_API_KEY_ENVIRONMENT_VARIABLE} is still set, so commands keep authenticating with that key.`);
    }
    return lines.join('\n');
}

/** Parses a wait limit in whole seconds. */
export function parseTimeoutSeconds(value: string): number {
    const parsed = z.coerce.number().int().positive().max(86_400).safeParse(value);
    if (!parsed.success) throw new InvalidArgumentError('must be a whole number of seconds between 1 and 86400');
    return parsed.data;
}
