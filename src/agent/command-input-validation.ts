import addFormats from 'ajv-formats';
import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import { z } from 'zod';
import { CliExit, type CliFieldIssue } from '../core/cli-errors.ts';
import {
    agentJsonObjectSchema,
    agentJsonValueSchema,
    describeCommandNextStep,
    type AgentJsonObject,
    type AgentJsonValue,
} from './agent-command-invocation.ts';
import { getAgentExactlyOneQueryFields, TOPIC_ARCHIVE_OPERATION_ID, type AgentCommandDefinition } from './openapi-command-catalog.ts';

const agentJsonArraySchema = z.array(agentJsonValueSchema);
/** Compiled validators, keyed by definition so catalogs derived from different specs never share one. */
const inputValidatorsByDefinition = new WeakMap<AgentCommandDefinition, ValidateFunction>();
const pathValidatorsByDefinition = new WeakMap<AgentCommandDefinition, ValidateFunction>();
const ajv = new Ajv2020({
    allErrors: true,
    strict: false,
    validateFormats: true,
    useDefaults: false,
    coerceTypes: false,
});
addFormats(ajv, {
    mode: 'full',
    formats: ['date-time', 'email', 'uri', 'uuid'],
});

/** Validates command input against the exact JSON Schema carried by the public OpenAPI document. */
export function assertAgentCommandInput(definition: AgentCommandDefinition, input: AgentJsonObject | undefined): void {
    const validator = getCommandInputValidator(definition);
    const candidate = input ?? {};
    const schemaValid = validator(candidate);
    const schemaErrors = validator.errors ?? [];
    const semanticIssues = collectAgentOperationSemanticIssues(definition.operationId, candidate);
    if (semanticIssues.length > 0 && (schemaValid || schemaErrors.every((issue) => isOperationSemanticSchemaKeyword(issue.keyword)))) {
        throwInputValidationFailure(definition, semanticIssues);
    }
    if (!schemaValid) {
        throwInputValidationFailure(definition, schemaErrors.map(toCliFieldIssue));
    }
}

/** Identifies generated combinator errors that an operation-specific semantic issue can explain more concisely. */
function isOperationSemanticSchemaKeyword(keyword: string): boolean {
    return ['anyOf', 'oneOf', 'required', 'const', 'uniqueItems', 'not', 'minProperties'].includes(keyword);
}

/** Throws the stable input validation failure shared by generated-schema and operation-level safety checks. */
function throwInputValidationFailure(definition: AgentCommandDefinition, fieldIssues: readonly CliFieldIssue[]): never {
    throw new CliExit(`Command input does not match the ${definition.command} schema`, 3, {
        code: 'CLI_INPUT_VALIDATION_FAILED',
        fieldIssues: dedupeFieldIssues(fieldIssues),
        nextStep: describeCommandNextStep(definition),
    });
}

/** Collapses identical validation issues so a caller sees each distinct problem once. */
function dedupeFieldIssues(fieldIssues: readonly CliFieldIssue[]): readonly CliFieldIssue[] {
    const seen = new Set<string>();
    return fieldIssues.filter((issue) => {
        const key = JSON.stringify(issue);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** Validates a positional path parameter against its exact catalog OpenAPI schema. */
export function assertAgentCommandPathParameter(definition: AgentCommandDefinition, pathValue: string | undefined): void {
    const pathParameter = definition.pathParameters[0];
    if (pathParameter === undefined || pathValue === undefined) return;

    const validator = getCommandPathValidator(definition, pathParameter.schema);
    if (validator(pathValue)) return;

    throw new CliExit(`Path parameter does not match the ${definition.command} schema: ${pathParameter.name}`, 3, {
        code: 'CLI_PATH_PARAMETER_VALIDATION_FAILED',
        fieldIssues: (validator.errors ?? []).map((issue) => ({
            ...toCliFieldIssue(issue),
            path: `/${pathParameter.name}${issue.instancePath}`,
        })),
        nextStep: describeCommandNextStep(definition),
    });
}

/**
 * Compiles every validator a catalog's commands will need, or throws `CLI_CATALOG_INVALID`.
 *
 * Ajv compiles lazily, so without this an uncompilable schema — an unresolvable `$ref`, a malformed
 * keyword — would surface only when someone ran the affected command. Compiling the whole catalog up
 * front reports the spec as invalid whichever command was asked for.
 */
export function precompileAgentCommandValidators(definitions: readonly AgentCommandDefinition[]): void {
    for (const definition of definitions) {
        getCommandInputValidator(definition);
        const pathParameter = definition.pathParameters[0];
        if (pathParameter !== undefined) getCommandPathValidator(definition, pathParameter.schema);
    }
}

/** Compiles and caches the input validator of one definition. */
function getCommandInputValidator(definition: AgentCommandDefinition): ValidateFunction {
    const cached = inputValidatorsByDefinition.get(definition);
    if (cached !== undefined) return cached;

    const validator = compileCommandInputValidator(definition);
    inputValidatorsByDefinition.set(definition, validator);
    return validator;
}

/** Compiles and caches the validator of the one positional path parameter a definition can have. */
function getCommandPathValidator(definition: AgentCommandDefinition, schema: AgentCommandDefinition['inputSchema']): ValidateFunction {
    const cached = pathValidatorsByDefinition.get(definition);
    if (cached !== undefined) return cached;

    const validator = compileCommandPathValidator(definition, schema);
    pathValidatorsByDefinition.set(definition, validator);
    return validator;
}

/** Builds the input validator for one command. */
function compileCommandInputValidator(definition: AgentCommandDefinition): ValidateFunction {
    return compileCatalogSchema(getEnforcedInputSchema(definition), `Command input schema cannot be compiled for ${definition.command}`);
}

/**
 * The JSON Schema `--input` is checked against, which `modem describe` shows.
 *
 * A request body is the spec's schema with every object that lists its properties closed, so a misspelled
 * field is refused instead of silently dropped by the server.
 */
export function getEnforcedInputSchema(definition: AgentCommandDefinition): AgentJsonObject {
    const schemaResult = agentJsonObjectSchema.safeParse(definition.inputSchema);
    if (!schemaResult.success) {
        throw new CliExit(`Command input schema is invalid for ${definition.command}`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }
    return definition.inputDestination === 'body' ? closeObjectSchema(schemaResult.data) : schemaResult.data;
}

/** Builds the positional path validator for one command. */
function compileCommandPathValidator(definition: AgentCommandDefinition, schema: AgentCommandDefinition['inputSchema']): ValidateFunction {
    const schemaResult = agentJsonObjectSchema.safeParse(schema);
    if (!schemaResult.success) {
        throw new CliExit(`Command path schema is invalid for ${definition.command}`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }
    return compileCatalogSchema(schemaResult.data, `Command path schema cannot be compiled for ${definition.command}`);
}

/** Compiles one catalog schema, reporting an Ajv refusal as an invalid catalog rather than an unexpected failure. */
function compileCatalogSchema(schema: AgentJsonObject, message: string): ValidateFunction {
    try {
        return ajv.compile(schema);
    } catch (cause) {
        throw new CliExit(message, 1, {
            code: 'CLI_CATALOG_INVALID',
            safeDetails: { reason: cause instanceof Error ? cause.message : 'the schema was refused' },
            cause,
        });
    }
}

/** Converts Ajv's pointer and keyword metadata into a stable field issue. */
function toCliFieldIssue(issue: ErrorObject): CliFieldIssue {
    const propertyNameResult = z.string().safeParse(issue.keyword === 'additionalProperties' ? issue.params.additionalProperty : undefined);
    const missingPropertyResult = z.string().safeParse(issue.keyword === 'required' ? issue.params.missingProperty : undefined);
    const suffix = propertyNameResult.success
        ? `/${propertyNameResult.data}`
        : missingPropertyResult.success
          ? `/${missingPropertyResult.data}`
          : '';
    const allowedValuesResult = z.array(agentJsonValueSchema).safeParse(issue.keyword === 'enum' ? issue.params.allowedValues : undefined);
    return {
        path: `${issue.instancePath}${suffix}` || '/',
        message: allowedValuesResult.success
            ? `must be one of ${allowedValuesResult.data.map((value) => JSON.stringify(value)).join(', ')}`
            : (issue.message ?? 'Invalid value'),
        code: issue.keyword,
    };
}

/** Keywords whose value maps names to schemas, holds one schema or a list of them, each for a value of its own. */
const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set(['properties', 'patternProperties', '$defs']);
const NESTED_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(['items', 'prefixItems', 'additionalProperties']);
/** Keywords listing alternative schemas for the same value. */
const ALTERNATIVE_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set(['anyOf', 'oneOf']);
/** Keywords that describe an object's properties, or schemas that may add to them. */
const OBJECT_SHAPE_KEYWORDS = [
    'properties',
    'patternProperties',
    'additionalProperties',
    'unevaluatedProperties',
    'allOf',
    'anyOf',
    'oneOf',
    'if',
    'dependentSchemas',
    '$ref',
] as const;

/**
 * Refuses undeclared properties wherever one schema alone lists an object's properties.
 *
 * An object several schemas describe together, as the parts of an `allOf` do, stays as declared: closing one
 * part would refuse the properties the others add. So does an object that says itself what else it takes.
 */
function closeObjectSchema(schema: AgentJsonObject): AgentJsonObject {
    const shapeKeywords = OBJECT_SHAPE_KEYWORDS.filter((keyword) => Object.hasOwn(schema, keyword));
    const hasOneShape = shapeKeywords.length === 1;
    const closed = Object.fromEntries(
        Object.entries(schema).map(([keyword, value]) => {
            if (SCHEMA_MAP_KEYWORDS.has(keyword)) return [keyword, closeSchemaMap(value)];
            const isNested = NESTED_SCHEMA_KEYWORDS.has(keyword) || (hasOneShape && ALTERNATIVE_SCHEMA_KEYWORDS.has(keyword));
            return [keyword, isNested ? closeNestedSchema(value) : value];
        }),
    );
    return hasOneShape && shapeKeywords[0] === 'properties' && schema.type === 'object'
        ? { ...closed, additionalProperties: false }
        : closed;
}

/** Closes each schema of a name-to-schema map. */
function closeSchemaMap(value: AgentJsonValue): AgentJsonValue {
    const mapResult = agentJsonObjectSchema.safeParse(value);
    if (!mapResult.success) return value;
    return Object.fromEntries(Object.entries(mapResult.data).map(([name, schema]) => [name, closeNestedSchema(schema)]));
}

/** Closes one schema or a list of them; `true` and `false` are schemas with nothing to close. */
function closeNestedSchema(value: AgentJsonValue): AgentJsonValue {
    const listResult = agentJsonArraySchema.safeParse(value);
    if (listResult.success) return listResult.data.map(closeNestedSchema);
    const schemaResult = agentJsonObjectSchema.safeParse(value);
    return schemaResult.success ? closeObjectSchema(schemaResult.data) : value;
}

/** Returns operation-level input safety issues that remain enforced when a generated schema is temporarily permissive. */
export function collectAgentOperationSemanticIssues(operationId: string, input: AgentJsonObject): readonly CliFieldIssue[] {
    const issues: CliFieldIssue[] = [];

    const exactlyOneQueryFields = getAgentExactlyOneQueryFields(operationId);
    if (exactlyOneQueryFields !== undefined) {
        const providedFields = exactlyOneQueryFields.filter((field) => input[field] !== undefined);
        if (providedFields.length !== 1) {
            issues.push({
                path: '/',
                message: `Exactly one of ${exactlyOneQueryFields.join(' or ')} must be provided`,
                code: 'exactly_one',
            });
        }
    }

    if (['companies.update', 'people.update', 'topics.update'].includes(operationId) && !hasEffectiveMutationField(input)) {
        issues.push({
            path: '/',
            message: 'At least one effective update field must be provided',
            code: 'empty_update',
        });
    }

    if (operationId === 'companies.bulkUpdate') {
        collectEmptyBulkItemIssues(input.companies, 'companyId', '/companies', issues);
    } else if (operationId === 'people.bulkUpdate') {
        collectEmptyBulkItemIssues(input.people, 'personId', '/people', issues);
    } else if (operationId === 'topics.bulkUpdate' && !hasEffectiveMutationField(input, new Set(['topicIds']))) {
        issues.push({
            path: '/',
            message: 'At least one effective update field besides topicIds must be provided',
            code: 'empty_bulk_update',
        });
    }

    if (
        ['topics.update', 'topics.bulkUpdate', TOPIC_ARCHIVE_OPERATION_ID].includes(operationId) &&
        input.archivedReason !== undefined &&
        input.archived !== true
    ) {
        issues.push({
            path: '/archivedReason',
            message: 'archivedReason can only be provided when archived is true',
            code: 'archived_reason_requires_archive',
        });
    }

    if (operationId === 'identities.identify') {
        const identificationsResult = agentJsonArraySchema.safeParse(input.identifications);
        for (const [index, identification] of (identificationsResult.success ? identificationsResult.data : []).entries()) {
            const identificationResult = agentJsonObjectSchema.safeParse(identification);
            if (!identificationResult.success || !hasEffectiveIdentificationSignal(identificationResult.data)) {
                issues.push({
                    path: `/identifications/${index}`,
                    message: 'An identification must contain a non-empty person or company block',
                    code: 'empty_identification',
                });
            }
        }
    }

    const mergeFields = getMergeOperationFields(operationId);
    if (mergeFields !== undefined) {
        collectMergeIdentifierIssues(input, mergeFields.sourceField, mergeFields.targetField, issues);
    }

    return issues;
}

/** Requires a non-empty person or company signal; empty helper arrays such as `overwrite` do not identify anything. */
function hasEffectiveIdentificationSignal(identification: AgentJsonObject): boolean {
    return ['person', 'company'].some((field) => {
        const blockResult = agentJsonObjectSchema.safeParse(identification[field]);
        return blockResult.success && Object.values(blockResult.data).some(hasEffectiveIdentificationValue);
    });
}

/** Treats empty arrays and empty nested objects as ineffective only at the identify semantic boundary. */
function hasEffectiveIdentificationValue(value: AgentJsonValue): boolean {
    if (Array.isArray(value)) return value.length > 0;
    const recordResult = agentJsonObjectSchema.safeParse(value);
    if (!recordResult.success) return true;
    return Object.values(recordResult.data).some(hasEffectiveIdentificationValue);
}

/** Reports bulk update rows that identify a record without changing any field. */
function collectEmptyBulkItemIssues(
    items: AgentJsonValue | undefined,
    identifierField: string,
    pathPrefix: string,
    issues: CliFieldIssue[],
): void {
    const itemsResult = agentJsonArraySchema.safeParse(items);
    for (const [index, item] of (itemsResult.success ? itemsResult.data : []).entries()) {
        const itemResult = agentJsonObjectSchema.safeParse(item);
        if (itemResult.success && hasEffectiveMutationField(itemResult.data, new Set([identifierField]))) continue;
        issues.push({
            path: `${pathPrefix}/${index}`,
            message: `At least one effective update field besides ${identifierField} must be provided`,
            code: 'empty_bulk_item',
        });
    }
}

/** Returns whether an update object contains a primitive, array, or non-empty nested object outside ignored fields. */
function hasEffectiveMutationField(input: AgentJsonObject, ignoredFields: ReadonlySet<string> = new Set()): boolean {
    return Object.entries(input).some(([field, value]) => !ignoredFields.has(field) && hasEffectiveMutationValue(value));
}

/** Treats null, false, and empty arrays as intentional mutations while rejecting empty nested objects. */
function hasEffectiveMutationValue(value: AgentJsonValue): boolean {
    if (Array.isArray(value)) return true;
    const recordResult = agentJsonObjectSchema.safeParse(value);
    if (!recordResult.success) return true;
    return Object.values(recordResult.data).some(hasEffectiveMutationValue);
}

/** Maps the three canonical merge operations onto their resource-specific identifier fields. */
function getMergeOperationFields(operationId: string): { readonly sourceField: string; readonly targetField: string } | undefined {
    switch (operationId) {
        case 'companies.merge':
            return { sourceField: 'sourceCompanyIds', targetField: 'targetCompanyId' };
        case 'people.merge':
            return { sourceField: 'sourcePersonIds', targetField: 'targetPersonId' };
        case 'topics.merge':
            return { sourceField: 'sourceTopicIds', targetField: 'targetTopicId' };
        default:
            return undefined;
    }
}

/** Rejects duplicate merge sources and target/source overlap before an irreversible mutation is sent. */
function collectMergeIdentifierIssues(input: AgentJsonObject, sourceField: string, targetField: string, issues: CliFieldIssue[]): void {
    const sourcesResult = z.array(z.string()).safeParse(input[sourceField]);
    if (!sourcesResult.success) return;
    const sources = sourcesResult.data;
    if (new Set(sources).size !== sources.length) {
        issues.push({
            path: `/${sourceField}`,
            message: 'Merge source identifiers must be unique',
            code: 'duplicate_merge_source',
        });
    }
    const targetResult = z.string().safeParse(input[targetField]);
    if (targetResult.success && sources.includes(targetResult.data)) {
        issues.push({
            path: `/${sourceField}`,
            message: `Merge sources must not include ${targetField}`,
            code: 'merge_target_overlap',
        });
    }
}
