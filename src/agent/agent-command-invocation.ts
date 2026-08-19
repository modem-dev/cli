import { InvalidArgumentError } from 'commander';
import { z } from 'zod';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliOutputFormat } from '../output/cli-output.ts';
import type { RecoveryInputReference } from '../request/recovery-input.ts';
import type { AgentCommandDefinition } from './openapi-command-catalog.ts';

/** Scalar values accepted in generated command JSON input and returned by JSON API responses. */
export type AgentJsonScalar = string | number | boolean | null;

/** Recursive JSON value contract shared by generated command input, responses, and recovery payloads. */
export type AgentJsonValue = AgentJsonScalar | AgentJsonObject | readonly AgentJsonValue[];

/** JSON object owned by the generated agent-command protocol. */
export interface AgentJsonObject {
    readonly [field: string]: AgentJsonValue;
}

/** Parses recursive JSON values used by generated command protocol boundaries. */
export const agentJsonValueSchema: z.ZodType<AgentJsonValue> = z.lazy(() =>
    z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(agentJsonValueSchema), z.record(z.string(), agentJsonValueSchema)]),
);

/** Parses top-level JSON objects accepted and emitted by generated commands. */
export const agentJsonObjectSchema = z.record(z.string(), agentJsonValueSchema);

/** Maximum nesting depth accepted before recursive generated-response validation begins. */
export const MAX_AGENT_RESPONSE_JSON_DEPTH = 100;

/** Maximum decoded values accepted before recursive generated-response validation begins. */
export const MAX_AGENT_RESPONSE_JSON_NODES = 10_000;

interface PendingAgentJsonValue {
    readonly depth: number;
    readonly value: AgentJsonValue;
}

/** Rejects oversized decoded response structures iteratively, before recursive Zod schemas can exhaust the stack. */
export function assertAgentResponseJsonWithinBudget(
    value: AgentJsonValue | undefined,
    maximumDepth = MAX_AGENT_RESPONSE_JSON_DEPTH,
    maximumNodes = MAX_AGENT_RESPONSE_JSON_NODES,
): void {
    if (value === undefined) return;
    const pendingValues: PendingAgentJsonValue[] = [{ depth: 0, value }];
    let scheduledNodes = 1;

    while (pendingValues.length > 0) {
        const pendingValue = pendingValues.pop();
        if (pendingValue === undefined) break;
        if (pendingValue.depth > maximumDepth || scheduledNodes > maximumNodes) {
            throw new CliExit('Generated command response exceeds safe JSON structure limits', 1, {
                code: 'CLI_RESPONSE_STRUCTURE_LIMIT',
                safeDetails: { maximum_depth: maximumDepth, maximum_nodes: maximumNodes },
            });
        }

        const { value: currentValue } = pendingValue;
        if (!isAgentJsonContainer(currentValue)) continue;
        if (isAgentJsonArray(currentValue)) {
            if (currentValue.length > maximumNodes - scheduledNodes) {
                throw new CliExit('Generated command response exceeds safe JSON structure limits', 1, {
                    code: 'CLI_RESPONSE_STRUCTURE_LIMIT',
                    safeDetails: { maximum_depth: maximumDepth, maximum_nodes: maximumNodes },
                });
            }
            scheduledNodes += currentValue.length;
            for (const childValue of currentValue) {
                pendingValues.push({ depth: pendingValue.depth + 1, value: childValue });
            }
            continue;
        }

        const childFields = Object.keys(currentValue);
        if (childFields.length > maximumNodes - scheduledNodes) {
            throw new CliExit('Generated command response exceeds safe JSON structure limits', 1, {
                code: 'CLI_RESPONSE_STRUCTURE_LIMIT',
                safeDetails: { maximum_depth: maximumDepth, maximum_nodes: maximumNodes },
            });
        }
        scheduledNodes += childFields.length;
        for (const field of childFields) {
            const childValue = currentValue[field];
            if (childValue !== undefined) pendingValues.push({ depth: pendingValue.depth + 1, value: childValue });
        }
    }
}

/** Narrows one generated JSON value to a traversable array or object. */
function isAgentJsonContainer(value: AgentJsonValue): value is readonly AgentJsonValue[] | AgentJsonObject {
    return value !== null && Object(value) === value;
}

/** Narrows one generated JSON container to its array representation. */
function isAgentJsonArray(value: readonly AgentJsonValue[] | AgentJsonObject): value is readonly AgentJsonValue[] {
    return Array.isArray(value);
}

/** Defines an own enumerable JSON field without invoking legacy prototype setters such as `__proto__`. */
export function defineAgentJsonOwnField(target: { [field: string]: AgentJsonValue }, field: string, value: AgentJsonValue): void {
    Object.defineProperty(target, field, {
        configurable: true,
        enumerable: true,
        value,
        writable: true,
    });
}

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
    input: AgentJsonObject | undefined,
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
