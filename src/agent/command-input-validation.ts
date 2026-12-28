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

/** Semantic-search inputs kept in the catalog schema but not yet a supported public capability. */
const UNAVAILABLE_SEMANTIC_SEARCH_FIELDS = ['embeddingSearch', 'minSimilarity'];

/** Reads the declared property names of an object JSON Schema without asserting the schema's runtime shape. */
const declaredPropertiesSchema = z.object({ properties: z.record(z.string(), z.unknown()).optional() });

/** True only for the operation whose catalog schema carries the semantic-search fields (the topic-list schema). */
function schemaDeclaresSemanticSearch(inputSchema: AgentCommandDefinition['inputSchema']): boolean {
    const parsed = declaredPropertiesSchema.safeParse(inputSchema);
    const properties = parsed.success ? parsed.data.properties : undefined;
    if (properties === undefined) return false;
    return UNAVAILABLE_SEMANTIC_SEARCH_FIELDS.some((field) => Object.hasOwn(properties, field));
}

/**
 * Rejects semantic-search inputs locally, before authentication or any network access.
 *
 * The catalog topic-list schema still carries `embeddingSearch`, `minSimilarity`, and a `similarity` sort so the
 * contract stays faithful to the OpenAPI document, but the capability is not yet supported, so these are refused
 * with a stable unavailable-capability error rather than sent. The check is scoped to the operation whose schema
 * declares these fields; every other command reaches its own schema-validation result.
 */
function assertSemanticSearchUnavailable(definition: AgentCommandDefinition, input: AgentJsonObject | undefined): void {
    if (input === undefined) return;
    if (!schemaDeclaresSemanticSearch(definition.inputSchema)) return;
    const unavailable = UNAVAILABLE_SEMANTIC_SEARCH_FIELDS.filter((field) => Object.hasOwn(input, field));
    const sortByResult = z.string().safeParse(input.sortBy);
    if (sortByResult.success && sortByResult.data === 'similarity') unavailable.push('sortBy=similarity');
    if (unavailable.length === 0) return;
    throw new CliExit(`Semantic search is not an available capability for ${definition.command}`, 3, {
        code: 'CLI_CAPABILITY_UNAVAILABLE',
        safeDetails: { capability: 'semantic_search', fields: unavailable },
        nextStep: describeCommandNextStep(definition),
    });
}

/** Validates command input against the exact JSON Schema carried by the public OpenAPI document. */
export function assertAgentCommandInput(definition: AgentCommandDefinition, input: AgentJsonObject | undefined): void {
    assertSemanticSearchUnavailable(definition, input);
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

/** Builds the input validator for one command, closing generated mutation objects first. */
function compileCommandInputValidator(definition: AgentCommandDefinition): ValidateFunction {
    const schemaResult = agentJsonObjectSchema.safeParse(definition.inputSchema);
    if (!schemaResult.success) {
        throw new CliExit(`Command input schema is invalid for ${definition.command}`, 1, {
            code: 'CLI_CATALOG_INVALID',
        });
    }
    const closedSchemaResult = agentJsonObjectSchema.safeParse(closeGeneratedMutationObjectSchemas(schemaResult.data));
    const validationSchema =
        definition.sideEffect === 'mutation' && closedSchemaResult.success ? closedSchemaResult.data : schemaResult.data;
    return compileCatalogSchema(validationSchema, `Command input schema cannot be compiled for ${definition.command}`);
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
        throw new CliExit(message, 1, { code: 'CLI_CATALOG_INVALID', cause });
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

/**
 * Closes every generated mutation object that declares properties. Zod's OpenAPI conversion can temporarily omit
 * `additionalProperties: false`; mutation commands must still reject misspelled fields instead of silently dropping them.
 */
function closeGeneratedMutationObjectSchemas(value: AgentJsonValue): AgentJsonValue {
    const arrayResult = agentJsonArraySchema.safeParse(value);
    if (arrayResult.success) return arrayResult.data.map(closeGeneratedMutationObjectSchemas);

    const recordResult = agentJsonObjectSchema.safeParse(value);
    if (!recordResult.success) return value;
    const transformed = Object.fromEntries(
        Object.entries(recordResult.data).map(([key, nestedValue]) => [key, closeGeneratedMutationObjectSchemas(nestedValue)]),
    );
    const propertiesResult = agentJsonObjectSchema.safeParse(recordResult.data.properties);
    if (recordResult.data.type === 'object' && propertiesResult.success) transformed.additionalProperties = false;
    return transformed;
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

    const createIdentityFields = getCreateOperationIdentityFields(operationId);
    if (createIdentityFields !== undefined) {
        collectDuplicateCreateIdentifierIssues(input, createIdentityFields, issues);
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

interface CreateOperationIdentityFields {
    readonly collectionField: string;
    readonly identifierFields: readonly string[];
}

/** Maps batch create operations onto the stable identifiers required to bind their response rows. */
function getCreateOperationIdentityFields(operationId: string): CreateOperationIdentityFields | undefined {
    switch (operationId) {
        case 'companies.createCompanies':
            return { collectionField: 'companies', identifierFields: ['domain', 'name'] };
        case 'people.createPeople':
            return { collectionField: 'people', identifierFields: ['displayName'] };
        default:
            return undefined;
    }
}

/** Rejects duplicate create identifiers before the server applies a batch that cannot be safely rebound for recovery. */
function collectDuplicateCreateIdentifierIssues(
    input: AgentJsonObject,
    fields: CreateOperationIdentityFields,
    issues: CliFieldIssue[],
): void {
    const itemsResult = agentJsonArraySchema.safeParse(input[fields.collectionField]);
    if (!itemsResult.success) return;

    const firstIndexByIdentifier = new Map<string, number>();
    for (const [index, item] of itemsResult.data.entries()) {
        const itemResult = agentJsonObjectSchema.safeParse(item);
        if (!itemResult.success) continue;
        const identifiersResult = z.array(z.string()).safeParse(fields.identifierFields.map((field) => itemResult.data[field]));
        if (!identifiersResult.success) continue;

        const identifierKey = JSON.stringify(identifiersResult.data);
        const firstIndex = firstIndexByIdentifier.get(identifierKey);
        if (firstIndex === undefined) {
            firstIndexByIdentifier.set(identifierKey, index);
            continue;
        }

        const identifierDescription =
            fields.identifierFields.length === 1 ? fields.identifierFields[0] : `${fields.identifierFields.join(' and ')} tuple`;
        issues.push({
            path: `/${fields.collectionField}/${index}`,
            message: `Create entries must use a unique ${identifierDescription}; duplicates /${fields.collectionField}/${firstIndex}`,
            code: 'duplicate_create_identifier',
        });
    }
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
