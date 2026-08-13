import addFormats from 'ajv-formats';
import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import { z } from 'zod';
import { CliExit, type CliFieldIssue } from './cli-errors.ts';
import type { AgentCommandDefinition } from './openapi-command-catalog.ts';

const jsonSchemaObject = z.record(z.string(), z.unknown());
const unknownArraySchema = z.array(z.unknown());
const validatorsByOperation = new Map<string, ValidateFunction>();
const pathValidatorsByOperation = new Map<string, ValidateFunction>();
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

/** Validates command input against the exact JSON Schema bundled from the public OpenAPI document. */
export function assertAgentCommandInput(definition: AgentCommandDefinition, input: Record<string, unknown> | undefined): void {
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
    if (semanticIssues.length > 0) throwInputValidationFailure(definition, semanticIssues);
}

/** Identifies generated combinator errors that an operation-specific semantic issue can explain more concisely. */
function isOperationSemanticSchemaKeyword(keyword: string): boolean {
    return ['anyOf', 'oneOf', 'required', 'const', 'uniqueItems', 'not', 'minProperties'].includes(keyword);
}

/** Throws the stable input validation failure shared by generated-schema and operation-level safety checks. */
function throwInputValidationFailure(definition: AgentCommandDefinition, fieldIssues: readonly CliFieldIssue[]): never {
    throw new CliExit(`Command input does not match the ${definition.command} schema`, 3, {
        code: 'CLI_INPUT_VALIDATION_FAILED',
        fieldIssues,
        nextSteps: [
            {
                action: 'inspect_command_schema',
                argv: ['modem', 'describe', definition.resource, ...(definition.action === undefined ? [] : [definition.action])],
            },
        ],
    });
}

/** Validates a positional path parameter against its exact bundled OpenAPI schema. */
export function assertAgentCommandPathParameter(definition: AgentCommandDefinition, pathValue: string | undefined): void {
    const pathParameter = definition.pathParameters[0];
    if (pathParameter === undefined || pathValue === undefined) return;

    const validator = getCommandPathValidator(definition, pathParameter.name, pathParameter.schema);
    if (validator(pathValue)) return;

    throw new CliExit(`Path parameter does not match the ${definition.command} schema: ${pathParameter.name}`, 3, {
        code: 'CLI_PATH_PARAMETER_VALIDATION_FAILED',
        fieldIssues: (validator.errors ?? []).map((issue) => ({
            ...toCliFieldIssue(issue),
            path: `/${pathParameter.name}${issue.instancePath}`,
        })),
        nextSteps: [
            {
                action: 'inspect_command_schema',
                argv: ['modem', 'describe', definition.resource, ...(definition.action === undefined ? [] : [definition.action])],
            },
        ],
    });
}

/** Compiles and caches one validator per stable OpenAPI operation id. */
function getCommandInputValidator(definition: AgentCommandDefinition): ValidateFunction {
    const cached = validatorsByOperation.get(definition.operationId);
    if (cached !== undefined) return cached;

    const schemaResult = jsonSchemaObject.safeParse(definition.inputSchema);
    if (!schemaResult.success) {
        throw new CliExit(`Bundled input schema is invalid for ${definition.command}`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }
    const closedSchemaResult = jsonSchemaObject.safeParse(closeGeneratedMutationObjectSchemas(schemaResult.data));
    const validationSchema =
        definition.sideEffect === 'mutation' && closedSchemaResult.success ? closedSchemaResult.data : schemaResult.data;
    const validator = ajv.compile(validationSchema);
    validatorsByOperation.set(definition.operationId, validator);
    return validator;
}

/** Compiles and caches one positional path validator per stable OpenAPI operation id. */
function getCommandPathValidator(definition: AgentCommandDefinition, parameterName: string, schema: unknown): ValidateFunction {
    const cacheKey = `${definition.operationId}:${parameterName}`;
    const cached = pathValidatorsByOperation.get(cacheKey);
    if (cached !== undefined) return cached;

    const schemaResult = jsonSchemaObject.safeParse(schema);
    if (!schemaResult.success) {
        throw new CliExit(`Bundled path schema is invalid for ${definition.command}`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }
    const validator = ajv.compile(schemaResult.data);
    pathValidatorsByOperation.set(cacheKey, validator);
    return validator;
}

/** Converts Ajv's pointer and keyword metadata into a stable field issue. */
function toCliFieldIssue(issue: ErrorObject): CliFieldIssue {
    const propertyName = issue.keyword === 'additionalProperties' ? issue.params.additionalProperty : undefined;
    const missingProperty = issue.keyword === 'required' ? issue.params.missingProperty : undefined;
    const suffix = typeof propertyName === 'string' ? `/${propertyName}` : typeof missingProperty === 'string' ? `/${missingProperty}` : '';
    return {
        path: `${issue.instancePath}${suffix}` || '/',
        message: issue.message ?? 'Invalid value',
        code: issue.keyword,
    };
}

/**
 * Closes every generated mutation object that declares properties. Zod's OpenAPI conversion can temporarily omit
 * `additionalProperties: false`; mutation commands must still reject misspelled fields instead of silently dropping them.
 */
function closeGeneratedMutationObjectSchemas(value: unknown): unknown {
    const arrayResult = unknownArraySchema.safeParse(value);
    if (arrayResult.success) return arrayResult.data.map(closeGeneratedMutationObjectSchemas);

    const recordResult = jsonSchemaObject.safeParse(value);
    if (!recordResult.success) return value;
    const transformed = Object.fromEntries(
        Object.entries(recordResult.data).map(([key, nestedValue]) => [key, closeGeneratedMutationObjectSchemas(nestedValue)]),
    );
    const propertiesResult = jsonSchemaObject.safeParse(recordResult.data.properties);
    if (recordResult.data.type === 'object' && propertiesResult.success) transformed.additionalProperties = false;
    return transformed;
}

/** Returns operation-level mutation safety issues that remain enforced when a generated schema is temporarily permissive. */
export function collectAgentOperationSemanticIssues(operationId: string, input: Record<string, unknown>): readonly CliFieldIssue[] {
    const issues: CliFieldIssue[] = [];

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
        (operationId === 'topics.update' || operationId === 'topics.bulkUpdate') &&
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
        const identificationsResult = unknownArraySchema.safeParse(input.identifications);
        for (const [index, identification] of (identificationsResult.success ? identificationsResult.data : []).entries()) {
            const identificationResult = jsonSchemaObject.safeParse(identification);
            if (!identificationResult.success || !hasEffectiveMutationField(identificationResult.data)) {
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

/** Reports bulk update rows that identify a record without changing any field. */
function collectEmptyBulkItemIssues(items: unknown, identifierField: string, pathPrefix: string, issues: CliFieldIssue[]): void {
    const itemsResult = unknownArraySchema.safeParse(items);
    for (const [index, item] of (itemsResult.success ? itemsResult.data : []).entries()) {
        const itemResult = jsonSchemaObject.safeParse(item);
        if (itemResult.success && hasEffectiveMutationField(itemResult.data, new Set([identifierField]))) continue;
        issues.push({
            path: `${pathPrefix}/${index}`,
            message: `At least one effective update field besides ${identifierField} must be provided`,
            code: 'empty_bulk_item',
        });
    }
}

/** Returns whether an update object contains a primitive, array, or non-empty nested object outside ignored fields. */
function hasEffectiveMutationField(input: Record<string, unknown>, ignoredFields: ReadonlySet<string> = new Set()): boolean {
    return Object.entries(input).some(([field, value]) => !ignoredFields.has(field) && hasEffectiveMutationValue(value));
}

/** Treats null, false, and empty arrays as intentional mutations while rejecting empty nested objects. */
function hasEffectiveMutationValue(value: unknown): boolean {
    if (Array.isArray(value)) return true;
    const recordResult = jsonSchemaObject.safeParse(value);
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
function collectMergeIdentifierIssues(
    input: Record<string, unknown>,
    sourceField: string,
    targetField: string,
    issues: CliFieldIssue[],
): void {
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
    if (typeof input[targetField] === 'string' && sources.includes(input[targetField])) {
        issues.push({
            path: `/${sourceField}`,
            message: `Merge sources must not include ${targetField}`,
            code: 'merge_target_overlap',
        });
    }
}
