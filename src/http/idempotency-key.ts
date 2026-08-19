import { randomUUID } from 'node:crypto';
import { CliExit } from '../core/cli-errors.ts';
import { isValidHttpHeaderValue } from './http-header-value.ts';

const IDEMPOTENT_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Applies a validated idempotency key to write methods and never to read methods. */
export function applyApiIdempotencyKey(
    headers: Headers,
    method: string,
    explicitKey: string | undefined,
    idempotencyEnabled: boolean,
): void {
    if (!IDEMPOTENT_WRITE_METHODS.has(method)) {
        if (explicitKey !== undefined || !idempotencyEnabled) {
            throw new CliExit('Idempotency controls are available only for write methods', 3, {
                code: 'CLI_IDEMPOTENCY_UNSUPPORTED',
            });
        }
        return;
    }
    if (explicitKey !== undefined && !idempotencyEnabled) {
        throw new CliExit('--idempotency-key cannot be combined with --no-idempotency', 3);
    }
    if (explicitKey !== undefined && (!explicitKey.trim() || explicitKey.length > 255 || !isValidHttpHeaderValue(explicitKey))) {
        throw new CliExit('Idempotency key must be nonblank, free of control characters, and at most 255 characters', 3);
    }
    if (!idempotencyEnabled) return;
    headers.set('Idempotency-Key', explicitKey ?? randomUUID());
}
