/** Exit codes form the stable command-line contract for local and HTTP failures. */
export type CliExitCode = 1 | 2 | 3 | 4 | 5;

/** One machine-readable field issue from local or server-side validation. */
export interface CliFieldIssue {
    readonly path: string;
    readonly message: string;
    readonly code?: string;
}

/** One safe executable recovery action represented without shell quoting ambiguity. */
export interface CliNextStep {
    readonly action: string;
    readonly argv: readonly string[];
}

/** Stable JSON failure envelope emitted when a command requests machine-readable output. */
export interface CliFailurePayload {
    readonly ok: false;
    readonly error: {
        readonly code: string;
        readonly message: string;
        readonly exit_code: CliExitCode;
        readonly status?: number;
        readonly request_id?: string;
        readonly retry_after?: string;
        readonly retryable?: boolean;
        readonly idempotency_key?: string;
        readonly field_issues?: readonly CliFieldIssue[];
        readonly details?: unknown;
    };
    readonly next_steps: readonly CliNextStep[];
}

interface CliExitDetails {
    readonly code?: string;
    readonly status?: number;
    readonly retryAfter?: string;
    readonly requestId?: string;
    readonly retryable?: boolean;
    readonly idempotencyKey?: string;
    readonly safeBody?: string;
    readonly safeDetails?: unknown;
    readonly fieldIssues?: readonly CliFieldIssue[];
    readonly nextSteps?: readonly CliNextStep[];
    readonly outputAlreadyWritten?: boolean;
    readonly cause?: unknown;
}

interface MutableCliFailureError {
    code: string;
    message: string;
    exit_code: CliExitCode;
    status?: number;
    request_id?: string;
    retry_after?: string;
    retryable?: boolean;
    idempotency_key?: string;
    field_issues?: readonly CliFieldIssue[];
    details?: unknown;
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
    readonly safeBody?: string;
    readonly safeDetails?: unknown;
    readonly fieldIssues: readonly CliFieldIssue[];
    readonly nextSteps: readonly CliNextStep[];
    readonly outputAlreadyWritten: boolean;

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
        this.safeBody = details.safeBody;
        this.safeDetails = details.safeDetails;
        this.fieldIssues = details.fieldIssues ?? [];
        this.nextSteps = details.nextSteps ?? [];
        this.outputAlreadyWritten = details.outputAlreadyWritten ?? false;
    }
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

/** Converts a classified CLI failure into the stable JSON error protocol. */
export function createCliFailurePayload(error: CliExit): CliFailurePayload {
    const failureError: MutableCliFailureError = {
        code: error.code,
        message: error.message,
        exit_code: error.exitCode,
    };
    if (error.status !== undefined) failureError.status = error.status;
    if (error.requestId !== undefined) failureError.request_id = error.requestId;
    if (error.retryAfter !== undefined) failureError.retry_after = error.retryAfter;
    if (error.retryable !== undefined) failureError.retryable = error.retryable;
    if (error.idempotencyKey !== undefined) failureError.idempotency_key = error.idempotencyKey;
    if (error.fieldIssues.length > 0) failureError.field_issues = error.fieldIssues;
    if (error.safeDetails !== undefined) failureError.details = error.safeDetails;

    return {
        ok: false,
        error: failureError,
        next_steps: error.nextSteps,
    };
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
