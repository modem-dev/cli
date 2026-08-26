import { randomUUID } from 'node:crypto';
import { CliExit } from '../core/cli-errors.ts';
import { isValidHttpHeaderValue } from './http-header-value.ts';

const IDEMPOTENT_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Validates caller-supplied idempotency controls without minting or emitting a key.
 *
 * A dry run calls this to certify the controls exactly as execution would, then constructs a key-free
 * request so it exposes no idempotency material.
 */
export function assertApiIdempotencyControls(method: string, explicitKey: string | undefined, idempotencyEnabled: boolean): void {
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
        throw new CliExit('Idempotency key must be nonblank, contain only valid HTTP header bytes, and be at most 255 characters', 3);
    }
}

/** Validates the idempotency controls, then sets the header on a write method — minting a key when none is given. */
export function applyApiIdempotencyKey(
    headers: Headers,
    method: string,
    explicitKey: string | undefined,
    idempotencyEnabled: boolean,
): void {
    assertApiIdempotencyControls(method, explicitKey, idempotencyEnabled);
    if (!IDEMPOTENT_WRITE_METHODS.has(method) || !idempotencyEnabled) return;
    headers.set('Idempotency-Key', explicitKey ?? randomUUID());
}
