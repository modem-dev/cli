/** Exit codes form the stable command-line contract for local and HTTP failures. */
export type CliExitCode = 1 | 2 | 3 | 4 | 5;

/** One machine-readable field issue from local or server-side validation. */
export interface CliFieldIssue {
    readonly path: string;
    readonly message: string;
    readonly code?: string;
}

/** Stable action names for the single executable recovery hop a failure may expose. */
type CliNextStepAction =
    | 'show_help'
    | 'list_commands'
    | 'inspect_command_schema'
    | 'authenticate'
    | 'verify_identity'
    | 'retry_request'
    | 'replay_request'
    | 'inspect_skill_status';

/** One safe executable recovery action represented without shell quoting ambiguity. */
export interface CliNextStep {
    readonly action: CliNextStepAction;
    readonly argv: readonly string[];
}

/** Creates the one canonical command for repairing CLI authentication. */
export function createAuthenticationNextStep(arguments_: readonly string[] = []): CliNextStep {
    return { action: 'authenticate', argv: ['modem', 'auth', 'login', ...arguments_] };
}

interface CliExitDetails {
    readonly code?: string;
    readonly status?: number;
    readonly retryAfter?: string;
    readonly requestId?: string;
    readonly retryable?: boolean;
    readonly idempotencyKey?: string;
    readonly safeDetails?: unknown;
    readonly fieldIssues?: readonly CliFieldIssue[];
    readonly nextStep?: CliNextStep;
    readonly outputAlreadyWritten?: boolean;
    readonly failureStream?: 'stdout' | 'stderr';
    readonly cause?: unknown;
}

/** Known local state after a success result could not be rendered. */
export interface AppliedLocalStateDetails {
    readonly local_state_outcome: 'applied';
    readonly credential_state?: 'absent' | 'stored';
    readonly skill_state?: 'linked';
    readonly path?: string;
}

/** Carries safe, user-facing failure details from command execution to the bootstrap. */
export class CliExit extends Error {
    readonly code: string;
    readonly exitCode: CliExitCode;
    readonly status?: number;
    readonly retryAfter?: string;
    readonly requestId?: string;
    readonly retryable?: boolean;
    readonly idempotencyKey?: string;
    readonly safeDetails?: unknown;
    readonly fieldIssues: readonly CliFieldIssue[];
    readonly nextStep?: CliNextStep;
    readonly outputAlreadyWritten: boolean;
    readonly failureStream: 'stdout' | 'stderr';

    constructor(message: string, exitCode: CliExitCode, details: CliExitDetails = {}) {
        super(message, details.cause === undefined ? undefined : { cause: details.cause });
        this.name = 'CliExit';
        this.code = details.code ?? defaultCliErrorCode(exitCode);
        this.exitCode = exitCode;
        this.status = details.status;
        this.retryAfter = details.retryAfter;
        this.requestId = details.requestId;
        this.retryable = details.retryable;
        this.idempotencyKey = details.idempotencyKey;
        this.safeDetails = details.safeDetails;
        this.fieldIssues = details.fieldIssues ?? [];
        this.nextStep = details.nextStep;
        this.outputAlreadyWritten = details.outputAlreadyWritten ?? false;
        this.failureStream = details.failureStream ?? 'stdout';
    }
}

/** Copies a classified failure after native output has already represented it on a command stream. */
export function markCliFailureOutputWritten(error: CliExit): CliExit {
    return copyCliFailure(error, { outputAlreadyWritten: true });
}

/** Routes a failure to stderr after a JSONL stream has started writing records to stdout. */
export function routeJsonlStreamFailure(error: CliExit): CliExit {
    return copyCliFailure(error, { failureStream: 'stderr' });
}

/** Copies a classified failure while replacing its optional single recovery hop. */
export function replaceCliFailureNextStep(error: CliExit, nextStep: CliNextStep): CliExit {
    return copyCliFailure(error, { nextStep });
}

/** Preserves a completed local state change when only rendering its success result failed. */
export function createAppliedLocalStateOutputFailure<Cause>(cause: Cause, outcomeDetails: AppliedLocalStateDetails): Cause | CliExit {
    if (!(cause instanceof CliExit) || cause.outputAlreadyWritten) return cause;
    const existingDetails = cliSafeDetailsObjectSchema.safeParse(cause.safeDetails);
    const safeDetails = existingDetails.success ? { ...existingDetails.data, ...outcomeDetails } : outcomeDetails;
    return new CliExit(cause.message, cause.exitCode, {
        code: cause.code,
        status: cause.status,
        retryAfter: cause.retryAfter,
        requestId: cause.requestId,
        retryable: cause.retryable,
        idempotencyKey: cause.idempotencyKey,
        safeDetails,
        fieldIssues: cause.fieldIssues,
        nextStep: cause.nextStep,
        cause,
    });
}

/** Copies a classified failure while changing only its output disposition. */
function copyCliFailure(error: CliExit, output: Pick<CliExitDetails, 'failureStream' | 'nextStep' | 'outputAlreadyWritten'>): CliExit {
    return new CliExit(error.message, error.exitCode, {
        code: error.code,
        status: error.status,
        retryAfter: error.retryAfter,
        requestId: error.requestId,
        retryable: error.retryable,
        idempotencyKey: error.idempotencyKey,
        safeDetails: error.safeDetails,
        fieldIssues: error.fieldIssues,
        nextStep: output.nextStep ?? error.nextStep,
        outputAlreadyWritten: output.outputAlreadyWritten ?? error.outputAlreadyWritten,
        failureStream: output.failureStream ?? error.failureStream,
        cause: error,
    });
}

/** Converts an HTTP status into the CLI's documented process exit code. */
export function mapHttpStatusToExitCode(status: number): 0 | CliExitCode {
    if (status >= 200 && status < 300) return 0;
    if (status === 401) return 2;
    if (status === 404) return 4;
    if (status === 429) return 5;
    if (status >= 400 && status < 500) return 3;
    return 1;
}

/** Assigns a stable fallback code when the originating boundary has no more specific classification. */
function defaultCliErrorCode(exitCode: CliExitCode): string {
    switch (exitCode) {
        case 1:
            return 'CLI_OPERATION_FAILED';
        case 2:
            return 'CLI_AUTH_REQUIRED';
        case 3:
            return 'CLI_USAGE_ERROR';
        case 4:
            return 'CLI_RESOURCE_NOT_FOUND';
        case 5:
            return 'CLI_RATE_LIMITED';
    }
}
import { z } from 'zod';

const cliSafeDetailsObjectSchema = z.record(z.string(), z.unknown());
