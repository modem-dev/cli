import { inspect } from 'node:util';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { readStoredCredential } from './credential-store.ts';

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

/** Resolves the sole file credential without consulting environment overrides, flags, or standard input. */
export async function resolveCliCredential(io: CliIo): Promise<RedactedCredential> {
    const storedCredential = await readStoredCredential(io);
    if (storedCredential === undefined) {
        throw new CliExit('Stored Modem credential is missing or invalid; run `modem auth login`', 2, {
            code: 'CLI_AUTH_REQUIRED',
            nextSteps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
        });
    }
    return new RedactedCredential(storedCredential.api_key);
}
