import { InvalidArgumentError } from 'commander';
import type { CliNextStep } from './cli-errors.ts';
import type { CliOutputFormat } from './cli-output.ts';
import type { AgentCommandDefinition } from './openapi-command-catalog.ts';
import type { RecoveryInputReference } from './recovery-input.ts';

/** Every option a generated resource command can accept, across read, mutation, and pagination variants. */
export interface AgentCommandOptions {
    readonly input?: string;
    readonly inputSha256?: string;
    readonly idempotencyKey?: string;
    readonly expectedOrgId?: string;
    readonly idempotency?: boolean;
    readonly format?: CliOutputFormat;
    readonly dryRun?: boolean;
    readonly page?: number;
    readonly limit?: number;
    readonly all?: boolean;
    readonly fields?: readonly string[];
    readonly includeUrl?: boolean;
    readonly org?: string;
    readonly plan?: boolean;
    readonly outputFile?: string;
}

/**
 * Builds a self-contained argv that replays the validated request. The resolved input is inlined
 * rather than referencing stdin or a file, so a recovery step still runs long after this process.
 */
export function createAgentExecutionArgv(
    definition: AgentCommandDefinition,
    pathId: string | undefined,
    input: Record<string, unknown> | undefined,
    options: AgentCommandOptions,
    idempotencyKey: string | undefined,
    recoveryInput?: RecoveryInputReference,
): readonly string[] {
    return [
        'modem',
        ...definition.command.split(' '),
        ...(pathId === undefined ? [] : [pathId]),
        ...(input === undefined
            ? []
            : recoveryInput === undefined
              ? ['--input', JSON.stringify(input)]
              : ['--input', recoveryInput.argument, '--input-sha256', recoveryInput.sha256]),
        ...(options.fields === undefined ? [] : ['--fields', options.fields.join(',')]),
        ...(options.includeUrl ? ['--include-url'] : []),
        ...(options.org === undefined ? [] : ['--org', options.org]),
        ...(options.expectedOrgId === undefined ? [] : ['--expected-org-id', options.expectedOrgId]),
        ...(options.idempotency === false
            ? ['--no-idempotency']
            : idempotencyKey === undefined
              ? []
              : ['--idempotency-key', idempotencyKey]),
        ...(options.outputFile === undefined ? [] : ['--output-file', options.outputFile]),
        '--format',
        options.format ?? 'json',
    ];
}

/** Creates the canonical recovery step for generated command schema inspection. */
export function describeCommandNextStep(definition: AgentCommandDefinition): CliNextStep {
    return {
        action: 'inspect_command_schema',
        argv: ['modem', 'describe', definition.resource, ...(definition.action === undefined ? [] : [definition.action])],
    };
}

/** Parses and deduplicates a comma-separated field projection, preserving the caller's order. */
export function parseFieldList(value: string, subject: string): readonly string[] {
    const fields = [
        ...new Set(
            value
                .split(',')
                .map((field) => field.trim())
                .filter(Boolean),
        ),
    ];
    if (fields.length === 0) throw new InvalidArgumentError(`fields must contain at least one ${subject}`);
    return fields;
}
