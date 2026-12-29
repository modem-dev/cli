import { z } from 'zod';

/** Exit codes form the stable command-line contract for local and HTTP failures. */
export type CliExitCode = 1 | 2 | 3 | 4 | 5 | 6;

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
    | 'inspect_skill_status'
    | 'resume'
    | 'confirm'
    | 'check_status'
    | 'list_tools'
    | 'list_profiles'
    | 'show_profile'
    | 'sign_out';

/** One safe executable recovery action represented without shell quoting ambiguity. */
export interface CliNextStep {
    readonly action: CliNextStepAction;
    readonly argv: readonly string[];
}

/** Creates the one canonical command for repairing CLI authentication. */
export function createAuthenticationNextStep(arguments_: readonly string[] = []): CliNextStep {
    return { action: 'authenticate', argv: ['modem', 'auth', 'login', ...arguments_] };
}

/** What a caller can do about a credential the server refused. */
export interface RejectedCredentialRecovery {
    /** Set only when the server's own words would mislead. */
    readonly message?: string;
    readonly nextStep?: CliNextStep;
}

/**
 * Says how to recover from a refused credential. An API key comes from `MODEM_API_KEY`, which wins over a stored
 * sign-in, so signing in cannot replace it and is not offered.
 */
export function createRejectedCredentialRecovery(credentialKind: 'api_key' | 'person'): RejectedCredentialRecovery {
    if (credentialKind === 'person') return { nextStep: createAuthenticationNextStep() };
    return { message: 'The API key in MODEM_API_KEY was rejected; replace it, or unset it to use a stored sign-in' };
}

interface CliExitDetails {
    readonly code?: string;
    readonly status?: number;
    readonly retryAfter?: string;
    readonly requestId?: string;
    readonly retryable?: boolean;
    /** The key a write was sent with, when repeating it is the way to recover; the failure's message then says so. */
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
    readonly skill_state?: 'linked' | 'copied';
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

/** Carries bounded applied-state and retry facts onto a replacement output failure. */
export function preserveCliFailureRecovery(original: CliExit, replacement: CliExit): CliExit {
    const replacementDetails = cliSafeDetailsObjectSchema.safeParse(replacement.safeDetails);
    let nextStep = replacement.nextStep;
    let idempotencyKey = replacement.idempotencyKey;
    let retryable = replacement.retryable;
    let requestId = replacement.requestId;
    let retryAfter = replacement.retryAfter;
    let localState: z.infer<typeof appliedLocalStateDetailsSchema> | undefined;
    let mutationState: z.infer<typeof mutationOutcomeDetailsSchema> | undefined;
    let batch: unknown;
    let bodyOmitted = false;
    let current: unknown = original;
    for (let depth = 0; depth < 8 && current instanceof CliExit; depth += 1) {
        nextStep ??= current.nextStep;
        idempotencyKey ??= current.idempotencyKey;
        retryable ??= current.retryable;
        requestId ??= current.requestId;
        retryAfter ??= current.retryAfter;

        const details = cliSafeDetailsObjectSchema.safeParse(current.safeDetails);
        const currentLocalState = appliedLocalStateDetailsSchema.safeParse(current.safeDetails);
        const currentMutationState = mutationOutcomeDetailsSchema.safeParse(current.safeDetails);
        if (localState === undefined && currentLocalState.success) localState = currentLocalState.data;
        if (mutationState === undefined && currentMutationState.success) mutationState = currentMutationState.data;
        if (details.success) {
            bodyOmitted ||= details.data.body_omitted === true;
            if (batch === undefined && Object.hasOwn(details.data, 'batch')) batch = details.data.batch;
        }
        current = current.cause;
    }
    if (
        localState === undefined &&
        mutationState === undefined &&
        batch === undefined &&
        nextStep === undefined &&
        idempotencyKey === undefined
    ) {
        return replacement;
    }

    const safeDetails = replacementDetails.success ? { ...replacementDetails.data } : {};
    if (localState !== undefined) Object.assign(safeDetails, localState);
    if (mutationState !== undefined) Object.assign(safeDetails, mutationState);
    if (batch !== undefined) safeDetails.batch = batch;
    if (bodyOmitted) safeDetails.body_omitted = true;

    return new CliExit(replacement.message, replacement.exitCode, {
        code: replacement.code,
        status: replacement.status,
        retryAfter,
        requestId,
        retryable,
        idempotencyKey,
        safeDetails,
        fieldIssues: replacement.fieldIssues,
        nextStep,
        failureStream: replacement.failureStream,
        cause: replacement,
    });
}

/** Copies a classified failure while changing only its output disposition. */
function copyCliFailure(error: CliExit, output: Pick<CliExitDetails, 'failureStream' | 'outputAlreadyWritten'>): CliExit {
    return new CliExit(error.message, error.exitCode, {
        code: error.code,
        status: error.status,
        retryAfter: error.retryAfter,
        requestId: error.requestId,
        retryable: error.retryable,
        idempotencyKey: error.idempotencyKey,
        safeDetails: error.safeDetails,
        fieldIssues: error.fieldIssues,
        nextStep: error.nextStep,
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
        case 6:
            return 'CLI_PENDING';
    }
}

const cliSafeDetailsObjectSchema = z.record(z.string(), z.unknown());
const appliedLocalStateDetailsSchema = z.object({
    local_state_outcome: z.literal('applied'),
    credential_state: z.enum(['absent', 'stored']).optional(),
    skill_state: z.enum(['linked', 'copied']).optional(),
    path: z.string().optional(),
});
const mutationOutcomeDetailsSchema = z.object({
    request_outcome: z.enum(['applied', 'unknown']),
    request_status: z.number().optional(),
    idempotency_key: z.string().optional(),
});

/**
 * The usage error for an argument or option a command needs and was not given, with the same code and
 * recovery as the parser's own. For input a person at a terminal may leave out, which the parser cannot require.
 */
export function createMissingInput(message: string, kind: 'argument' | 'option', helpArgv: readonly string[]): CliExit {
    return new CliExit(message, 3, {
        code: kind === 'argument' ? 'CLI_ARGUMENT_REQUIRED' : 'CLI_OPTION_REQUIRED',
        nextStep: { action: 'show_help', argv: [...helpArgv] },
    });
}
