import { z } from 'zod';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliOutputFormat } from '../output/cli-output.ts';
import { isJsonDeeperThan, MAX_JSON_DEPTH } from '../safety/secret-redaction.ts';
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

/** Refuses a response nested too deeply for the recursive schemas and serializers that follow. Its size is bounded by the transport. */
export function assertAgentResponseJsonWithinBudget(value: AgentJsonValue | undefined): void {
    if (value === undefined || !isJsonDeeperThan(value, MAX_JSON_DEPTH)) return;
    throw new CliExit('Generated command response is nested too deeply', 1, {
        code: 'CLI_RESPONSE_STRUCTURE_LIMIT',
        safeDetails: { maximum_depth: MAX_JSON_DEPTH },
    });
}

/** Every option a generated resource command can accept, across read, mutation, and pagination variants. */
export interface AgentCommandOptions {
    readonly input?: string;
    readonly idempotencyKey?: string;
    readonly idempotency?: boolean;
    readonly format?: CliOutputFormat;
    readonly dryRun?: boolean;
    readonly page?: number;
    readonly limit?: number;
    readonly all?: boolean;
    readonly jq?: string;
    readonly includeUrl?: boolean;
    readonly org?: string;
    readonly outputFile?: string;
}

/** Creates the canonical recovery step for generated command schema inspection. */
export function describeCommandNextStep(definition: AgentCommandDefinition): CliNextStep {
    return {
        action: 'inspect_command_schema',
        argv: ['modem', 'describe', definition.resource, ...(definition.action === undefined ? [] : [definition.action])],
    };
}
