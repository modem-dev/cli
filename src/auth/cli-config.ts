import { inspect } from 'node:util';
import { CliExit, createAuthenticationNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { readStoredCredential, type CredentialFailureReason } from './credential-store.ts';

/** The fixed production API root used by every CLI request. */
export const MODEM_PRODUCTION_API_URL = 'https://api.modem.dev/v1/';

/** The fixed production dashboard origin used by every CLI browser link. */
export const MODEM_PRODUCTION_DASHBOARD_URL = 'https://app.modem.dev/';

/** Keeps a credential secret available for authentication while rendering it as redacted. */
export class RedactedCredential {
    readonly #value: string;

    constructor(value: string) {
        this.#value = value;
    }

    /** Returns the secret only at the authorization-header boundary. */
    reveal(): string {
        return this.#value;
    }

    /** Prevents accidental interpolation from exposing the credential. */
    toString(): string {
        return '[REDACTED]';
    }

    /** Prevents Node inspection and error diagnostics from exposing the credential. */
    [inspect.custom](): string {
        return 'RedactedCredential([REDACTED])';
    }
}

/** Reasons whose state `modem auth login` can safely repair, so an executable recovery command is offered. */
const REPAIRABLE_CREDENTIAL_REASONS = new Set<CredentialFailureReason>(['missing', 'invalid', 'unprotected']);

/** Human-safe message for each unavailable-credential reason; none reveals credential material. */
const CREDENTIAL_FAILURE_MESSAGES = {
    missing: 'No Modem credential is stored; run `modem auth login`',
    invalid: 'Stored Modem credential is invalid; run `modem auth login`',
    unreadable: 'Stored Modem credential could not be read',
    insecure: 'Stored Modem credential path is unsafe to read',
    unprotected: 'Stored Modem credential is readable by other users; run `modem auth login` to rewrite it at mode 0600, or chmod 600 it',
} satisfies Record<CredentialFailureReason, string>;

/** Resolves the sole file credential without consulting environment overrides, flags, or standard input. */
export async function resolveCliCredential(io: CliIo): Promise<RedactedCredential> {
    const result = await readStoredCredential(io);
    if (result.status === 'ok') return new RedactedCredential(result.credential.api_key);
    throw createCredentialAuthRequired(result.reason);
}

/** Maps an unavailable-credential reason to `CLI_AUTH_REQUIRED`, offering login recovery only when it can repair. */
function createCredentialAuthRequired(reason: CredentialFailureReason): CliExit {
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
