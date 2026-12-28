import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { CliExit, createAppliedLocalStateOutputFailure, routeJsonlStreamFailure } from '../core/cli-errors.ts';
import { createTestCliIo } from '../core/test-cli-io.ts';
import type { CliHttpResponse } from '../http/http-contracts.ts';
import { createCliFailureEnvelope, createCliSuccessEnvelope } from './cli-output.ts';
import {
    prepareBoundedCliFailure,
    reserveRawCommandOutput,
    resolveModemCacheDirectory,
    writeBoundedCliFailure,
    writeBoundedCommandPayload,
} from './command-output.ts';

const HOSTILE_PATH_CONTROL = '\u009b';
const successArtifactEnvelopeSchema = z.object({
    data: z.object({ artifact: z.object({ path: z.string(), automatic: z.boolean(), byte_count: z.number(), sha256: z.string() }) }),
    meta: z.record(z.string(), z.unknown()),
});
const failureArtifactEnvelopeSchema = z.object({
    ok: z.literal(false),
    data: z.null(),
    error: z.object({
        code: z.string(),
        details: z.object({
            artifact: z.object({
                path: z.string(),
                format: z.string(),
                automatic: z.boolean(),
                byte_count: z.number(),
                sha256: z.string(),
            }),
        }),
    }),
    next_steps: z.array(z.unknown()).optional(),
});

function successfulResponse(): CliHttpResponse {
    return {
        status: 200,
        headers: new Headers({ 'Request-Id': 'req_output_receipt' }),
        rawText: '',
        parsedBody: undefined,
    };
}

function createPayloadWithSerializedEnvelopeBytes(byteCount: number) {
    const emptyEnvelopeBytes = Buffer.byteLength(JSON.stringify(createCliSuccessEnvelope({ value: '' })));
    return { value: 'x'.repeat(byteCount - emptyEnvelopeBytes) };
}

function expectRawReceiptPathRendering(stdout: string, expectedPath: string, stdoutIsTTY: boolean): void {
    expect(JSON.parse(stdout)).toMatchObject({ path: expectedPath });
    expect(stdout).toContain(stdoutIsTTY ? '\\u009b' : HOSTILE_PATH_CONTROL);
    expect(stdout).not.toContain(stdoutIsTTY ? HOSTILE_PATH_CONTROL : '\\u009b');
}

it('uses pretty-printed bytes when deciding whether to externalize an interactive failure', async () => {
    const error = new CliExit('batch failed', 1, {
        safeDetails: { items: Array.from({ length: 20 }, (_value, index) => ({ index, value: 'item' })) },
    });
    const envelope = createCliFailureEnvelope(error);
    const compactBytes = Buffer.byteLength(JSON.stringify(envelope));
    const prettyBytes = Buffer.byteLength(JSON.stringify(envelope, undefined, 2));
    const outputBudget = Math.floor((compactBytes + prettyBytes) / 2);
    expect(prettyBytes).toBeGreaterThan(outputBudget);
    expect(compactBytes).toBeLessThanOrEqual(outputBudget);

    const prettyIo = createTestCliIo({ stdoutIsTTY: true, env: { MODEM_OUTPUT_BUDGET_BYTES: String(outputBudget) } });
    await writeBoundedCliFailure(prettyIo, error, 'pretty');
    expect(JSON.parse(prettyIo.stdout.join(''))).toMatchObject({ error: { details: { artifact: { automatic: true } } } });

    const compactIo = createTestCliIo({ stdoutIsTTY: true, env: { MODEM_OUTPUT_BUDGET_BYTES: String(outputBudget) } });
    await writeBoundedCliFailure(compactIo, error, 'json');
    expect(compactIo.files.size).toBe(0);
    expect(JSON.parse(compactIo.stdout.join(''))).toMatchObject({ error: { details: { items: expect.any(Array) } } });

    // The terminal default is text on stderr: nothing to externalize, nothing on stdout.
    const textIo = createTestCliIo({ stdoutIsTTY: true, env: { MODEM_OUTPUT_BUDGET_BYTES: String(outputBudget) } });
    await writeBoundedCliFailure(textIo, error);
    expect(textIo.files.size).toBe(0);
    expect(textIo.stdout).toEqual([]);
    expect(textIo.stderr.join('')).toBe('error: batch failed\n  code: CLI_OPERATION_FAILED\n');
});

it('keeps exactly 40 KB inline and externalizes the next byte outside the working directory', async () => {
    const inlineIo = createTestCliIo();
    await writeBoundedCommandPayload(inlineIo, { payload: createPayloadWithSerializedEnvelopeBytes(40_000) });
    expect(Buffer.byteLength(inlineIo.stdout.join(''))).toBe(40_001);
    expect(inlineIo.files.size).toBe(0);

    const externalIo = createTestCliIo();
    await writeBoundedCommandPayload(externalIo, { payload: createPayloadWithSerializedEnvelopeBytes(40_001) });
    const receipt = successArtifactEnvelopeSchema.parse(JSON.parse(externalIo.stdout.join(''))).data.artifact;
    expect(receipt.path.startsWith(path.join(resolveModemCacheDirectory(externalIo), 'artifacts'))).toBe(true);
    expect(receipt.path.startsWith(externalIo.cwd())).toBe(false);
    expect(receipt.byte_count).toBe(40_001);
});

it('ignores relative cache roots and always resolves an absolute non-workspace fallback', () => {
    const homeIo = createTestCliIo({ env: { XDG_CACHE_HOME: '.cache', HOME: '/home/test' } });
    expect(resolveModemCacheDirectory(homeIo)).toBe('/home/test/.cache/modem');

    const temporaryIo = createTestCliIo({ env: { XDG_CACHE_HOME: '.cache', HOME: 'relative-home' } });
    const cacheDirectory = resolveModemCacheDirectory(temporaryIo);
    expect(path.isAbsolute(cacheDirectory)).toBe(true);
    expect(cacheDirectory.startsWith(temporaryIo.cwd())).toBe(false);
    expect(cacheDirectory.startsWith(tmpdir())).toBe(true);
});

it('stores an oversized complete failure and emits its receipt without changing failure status', async () => {
    const error = new CliExit('Batch request failed', 1, {
        code: 'CLI_BATCH_PARTIAL_FAILURE',
        safeDetails: { results: Array.from({ length: 20 }, (_value, index) => ({ index, error: 'not found' })) },
        nextStep: { action: 'retry_request', argv: ['modem', 'topics', 'list'] },
    });
    const completeEnvelope = createCliFailureEnvelope(error);
    const serializedCompleteEnvelope = JSON.stringify(completeEnvelope);
    const io = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });

    const preparedFailure = await prepareBoundedCliFailure(io, error, 'json');
    const emittedFailure = await writeBoundedCliFailure(io, preparedFailure, 'json');

    const emittedEnvelope = failureArtifactEnvelopeSchema.parse(JSON.parse(io.stdout.join('')));
    const artifact = emittedEnvelope.error.details.artifact;
    expect(emittedFailure).toMatchObject({ code: error.code, exitCode: error.exitCode });
    expect(emittedFailure.outputExternalizationOutcome).toBe('externalized');
    expect(emittedEnvelope).toMatchObject({ ok: false, data: null, next_steps: [error.nextStep] });
    expect(io.files.get(artifact.path)).toBe(serializedCompleteEnvelope);
    expect(artifact).toMatchObject({
        automatic: true,
        format: 'json',
        byte_count: Buffer.byteLength(serializedCompleteEnvelope),
        sha256: createHash('sha256').update(serializedCompleteEnvelope).digest('hex'),
    });
});

it('keeps an externalized JSONL stream failure on stderr', async () => {
    const io = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });
    const error = routeJsonlStreamFailure(
        new CliExit('Later page failed', 1, {
            code: 'CLI_PAGINATION_FAILED',
            safeDetails: { rows: Array.from({ length: 20 }, (_value, index) => ({ index })) },
        }),
    );

    await writeBoundedCliFailure(io, error, 'jsonl');

    expect(io.stdout).toEqual([]);
    const emittedEnvelope = failureArtifactEnvelopeSchema.parse(JSON.parse(io.stderr.join('')));
    expect(emittedEnvelope).toMatchObject({
        ok: false,
        data: null,
        error: { code: 'CLI_PAGINATION_FAILED', details: { artifact: { automatic: true } } },
    });
    expect(io.files.has(emittedEnvelope.error.details.artifact.path)).toBe(true);
});

it('preserves applied local state when failure artifact creation fails', async () => {
    const baseIo = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });
    const io = {
        ...baseIo,
        writeFile: async () => {
            throw new Error('artifact storage unavailable');
        },
    };
    const originalFailure = new CliExit('Credential receipt could not be written', 1, {
        code: 'CLI_OUTPUT_WRITE_FAILED',
        safeDetails: { values: Array.from({ length: 20 }, (_value, index) => ({ index })) },
    });
    const appliedFailure = createAppliedLocalStateOutputFailure(originalFailure, {
        local_state_outcome: 'applied',
        credential_state: 'stored',
    });

    const preparedFailure = await prepareBoundedCliFailure(io, appliedFailure);
    await writeBoundedCliFailure(io, preparedFailure);

    expect(preparedFailure).toMatchObject({
        code: 'CLI_OUTPUT_WRITE_FAILED',
        outputExternalizationOutcome: 'failed',
        safeDetails: { local_state_outcome: 'applied', credential_state: 'stored' },
    });
    expect(JSON.parse(io.stdout.join(''))).toMatchObject({
        error: { code: 'CLI_OUTPUT_WRITE_FAILED', details: { local_state_outcome: 'applied', credential_state: 'stored' } },
    });
});

it('preserves mutation outcome and replay guidance when failure artifact creation fails', async () => {
    const baseIo = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });
    const io = {
        ...baseIo,
        writeFile: async () => {
            throw new Error('artifact storage unavailable');
        },
    };
    const originalFailure = new CliExit('Mutation outcome is unknown', 1, {
        code: 'CLI_NETWORK_REQUEST_FAILED',
        retryable: true,
        idempotencyKey: 'same-request-key',
        safeDetails: {
            request_outcome: 'unknown',
            idempotency_key: 'same-request-key',
            values: Array.from({ length: 20 }, (_value, index) => ({ index })),
        },
        nextStep: {
            action: 'replay_request',
            argv: ['modem', 'api', 'POST', '/topics', '--idempotency-key', 'same-request-key'],
        },
    });

    const preparedFailure = await prepareBoundedCliFailure(io, originalFailure);
    await writeBoundedCliFailure(io, preparedFailure);

    expect(preparedFailure).toMatchObject({
        code: 'CLI_OUTPUT_WRITE_FAILED',
        retryable: true,
        idempotencyKey: 'same-request-key',
        outputExternalizationOutcome: 'failed',
        safeDetails: { request_outcome: 'unknown', idempotency_key: 'same-request-key' },
        nextStep: { action: 'replay_request' },
    });
    expect(JSON.parse(io.stdout.join(''))).toMatchObject({
        error: {
            code: 'CLI_OUTPUT_WRITE_FAILED',
            retryable: true,
            details: { request_outcome: 'unknown', idempotency_key: 'same-request-key' },
        },
        next_steps: [{ action: 'replay_request', argv: expect.arrayContaining(['same-request-key']) }],
    });
});

it('preserves the batch outcome classification when the failure artifact cannot be written', async () => {
    const baseIo = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });
    const io = {
        ...baseIo,
        writeFile: async () => {
            throw new Error('artifact storage unavailable');
        },
    };
    const batch = {
        summary: {
            outcome: 'indeterminate',
            requested_count: 2,
            confirmed_success_count: 0,
            confirmed_failure_count: 0,
            unresolved_count: 2,
        },
        binding_reason: 'count_proof_mismatch',
        reported: { mergedCount: 1 },
    };
    const originalFailure = new CliExit('Batch mutation response cannot be bound to the original request', 1, {
        code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
        safeDetails: {
            batch,
            request_outcome: 'applied',
            values: Array.from({ length: 20 }, (_value, index) => ({ index })),
        },
    });

    const preparedFailure = await prepareBoundedCliFailure(io, originalFailure);

    // The unbound batch is the whole point of this failure, so it survives a degraded artifact write.
    expect(preparedFailure).toMatchObject({
        code: 'CLI_OUTPUT_WRITE_FAILED',
        outputExternalizationOutcome: 'failed',
        safeDetails: { batch, request_outcome: 'applied' },
    });
});

it('preserves externalized mutation recovery when the first failure write throws', async () => {
    const baseIo = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '100' } });
    let writeAttempts = 0;
    const io = {
        ...baseIo,
        writeStdout: (text: string) => {
            writeAttempts += 1;
            if (writeAttempts === 1) throw new Error('stdout write failed');
            baseIo.writeStdout(text);
        },
    };
    const originalFailure = new CliExit('Mutation outcome is unknown', 1, {
        code: 'CLI_NETWORK_REQUEST_FAILED',
        retryable: true,
        idempotencyKey: 'same-request-key',
        safeDetails: {
            request_outcome: 'unknown',
            idempotency_key: 'same-request-key',
            values: Array.from({ length: 20 }, (_value, index) => ({ index })),
        },
        nextStep: {
            action: 'replay_request',
            argv: ['modem', 'api', 'POST', '/topics', '--idempotency-key', 'same-request-key'],
        },
    });

    const emittedFailure = await writeBoundedCliFailure(io, originalFailure);
    const emittedEnvelope = JSON.parse(io.stdout.join(''));

    expect(writeAttempts).toBe(2);
    expect(emittedFailure).toMatchObject({
        code: 'CLI_OUTPUT_WRITE_FAILED',
        retryable: true,
        idempotencyKey: 'same-request-key',
        safeDetails: {
            request_outcome: 'unknown',
            idempotency_key: 'same-request-key',
            artifact: expect.objectContaining({ automatic: true }),
        },
        nextStep: { action: 'replay_request' },
    });
    expect(emittedEnvelope).toMatchObject({
        error: {
            code: 'CLI_OUTPUT_WRITE_FAILED',
            details: {
                request_outcome: 'unknown',
                idempotency_key: 'same-request-key',
                artifact: { automatic: true },
            },
        },
        next_steps: [{ action: 'replay_request', argv: expect.arrayContaining(['same-request-key']) }],
    });
});

it('applies jq before spilling and hashes the exact transformed bytes', async () => {
    const transformed = '{"id":"topic-1"}\n{"id":"topic-2"}\n';
    const io = createTestCliIo({
        env: { MODEM_OUTPUT_BUDGET_BYTES: '1' },
        runCommand: () => ({ code: 0, stdout: transformed, stderr: '' }),
    });

    await writeBoundedCommandPayload(io, {
        payload: [{ id: 'topic-1' }, { id: 'topic-2' }],
        meta: { operation_id: 'topics.list' },
        jq: '.data[]',
    });

    const receiptEnvelope = successArtifactEnvelopeSchema.parse(JSON.parse(io.stdout.join('')));
    const receipt = receiptEnvelope.data.artifact;
    expect(io.files.get(receipt.path)).toBe(transformed);
    expect(receipt).toMatchObject({
        byte_count: Buffer.byteLength(transformed),
        sha256: createHash('sha256').update(transformed).digest('hex'),
    });
    expect(io.commands[0]?.stdin).toContain('"protocol_version":"1"');
});

it('writes exact jq stdout to an explicit output file without projecting its receipt', async () => {
    const transformed = '"topic-1"\n"topic-2"\n';
    const io = createTestCliIo({
        runCommand: () => ({ code: 0, stdout: transformed, stderr: '' }),
    });

    await writeBoundedCommandPayload(io, {
        payload: [{ id: 'topic-1' }, { id: 'topic-2' }],
        jq: '.data[].id',
        outputFile: 'ids.json',
    });

    expect(io.files.get('/workspace/ids.json')).toBe(transformed);
    expect(JSON.parse(io.stdout.join(''))).toMatchObject({
        protocol_version: '1',
        ok: true,
        data: {
            artifact: {
                path: '/workspace/ids.json',
                automatic: false,
                byte_count: Buffer.byteLength(transformed),
                sha256: createHash('sha256').update(transformed).digest('hex'),
            },
        },
    });
    expect(io.commands).toHaveLength(1);
});

it('preserves exact inline jq bytes including multiple values and empty output', async () => {
    const outputs = ['1\n2\n', ''];
    const io = createTestCliIo({
        runCommand: () => ({ code: 0, stdout: outputs.shift() ?? '', stderr: '' }),
    });

    await writeBoundedCommandPayload(io, { payload: [1, 2], jq: '.data[]' });
    await writeBoundedCommandPayload(io, { payload: [], jq: '.data[]' });

    expect(io.stdout.join('')).toBe('1\n2\n');
});

it('rejects over-budget jq expansion when a command cannot create another artifact', async () => {
    const io = createTestCliIo({
        env: { MODEM_OUTPUT_BUDGET_BYTES: '4' },
        runCommand: () => ({ code: 0, stdout: '12345', stderr: '' }),
    });

    await expect(
        writeBoundedCommandPayload(io, {
            payload: { id: 'topic-1' },
            jq: '.data',
            allowAutomaticArtifact: false,
        }),
    ).rejects.toMatchObject({
        code: 'CLI_JQ_OUTPUT_BUDGET_EXCEEDED',
        safeDetails: { byte_count: 5, output_budget_bytes: 4 },
    });
    expect(io.stdout).toEqual([]);
    expect(io.files.size).toBe(0);
});

describe.each([
    { label: 'interactive stdout', stdoutIsTTY: true },
    { label: 'piped stdout', stdoutIsTTY: false },
])('command output receipts on $label', ({ stdoutIsTTY }) => {
    it('renders an ordinary artifact receipt safely without changing its JSON value', async () => {
        const outputFile = `ordinary-${HOSTILE_PATH_CONTROL}.json`;
        const expectedPath = `/workspace/${outputFile}`;
        const io = createTestCliIo({ stdoutIsTTY });

        await writeBoundedCommandPayload(io, {
            payload: { ok: true },
            response: successfulResponse(),
            outputFile,
            format: 'json',
        });

        const storedEnvelope = io.files.get(expectedPath);
        if (storedEnvelope === undefined) throw new Error('Expected the complete success envelope in the explicit output file');
        const receiptEnvelope = JSON.parse(io.stdout.join(''));
        expect(JSON.parse(storedEnvelope)).toEqual({
            protocol_version: '1',
            ok: true,
            data: { ok: true },
            meta: { status: 200, request_id: 'req_output_receipt' },
        });
        expect(receiptEnvelope).toEqual({
            protocol_version: '1',
            ok: true,
            data: {
                artifact: {
                    path: expectedPath,
                    format: 'json',
                    byte_count: Buffer.byteLength(storedEnvelope),
                    sha256: createHash('sha256').update(storedEnvelope).digest('hex'),
                    automatic: false,
                },
            },
            meta: { status: 200, request_id: 'req_output_receipt', externalized: true },
        });
        expect(receiptEnvelope).not.toHaveProperty('next_steps');
        expect(io.stdout.join('')).toContain(stdoutIsTTY ? '\\u009b' : HOSTILE_PATH_CONTROL);
        expect(io.stdout.join('')).not.toContain(stdoutIsTTY ? HOSTILE_PATH_CONTROL : '\\u009b');
        expect(io.stderr).toEqual([]);
    });

    it('renders a streamed raw receipt safely without changing its JSON value', async () => {
        const outputFile = `raw-${HOSTILE_PATH_CONTROL}.bin`;
        const expectedPath = `/workspace/${outputFile}`;
        const io = createTestCliIo({ stdoutIsTTY });
        const reservation = await reserveRawCommandOutput(io, outputFile);

        await reservation.write(new TextEncoder().encode('first'));
        await reservation.write(new TextEncoder().encode('-second'));
        await reservation.complete();

        expect(io.files.get(expectedPath)).toBe('first-second');
        expectRawReceiptPathRendering(io.stdout.join(''), expectedPath, stdoutIsTTY);
        const receipt = JSON.parse(io.stdout.join(''));
        expect(receipt).toMatchObject({ format: 'raw' });
        expect(receipt).not.toHaveProperty('next_steps');
        expect(io.stderr).toEqual([]);
    });
});

it('hashes and stores the complete normal success envelope when output automatically spills', async () => {
    const io = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '1' } });

    await writeBoundedCommandPayload(io, {
        payload: { records: [{ id: 'topic-1' }] },
        response: successfulResponse(),
        meta: { operation_id: 'topics.list' },
    });

    const receiptEnvelope = successArtifactEnvelopeSchema.parse(JSON.parse(io.stdout.join('')));
    const artifact = receiptEnvelope.data.artifact;
    const storedEnvelope = io.files.get(artifact.path);
    if (storedEnvelope === undefined) throw new Error('Expected the complete success envelope in the automatic artifact');
    expect(JSON.parse(storedEnvelope)).toEqual({
        protocol_version: '1',
        ok: true,
        data: { records: [{ id: 'topic-1' }] },
        meta: { operation_id: 'topics.list', status: 200, request_id: 'req_output_receipt' },
    });
    expect(artifact).toMatchObject({
        automatic: true,
        byte_count: Buffer.byteLength(storedEnvelope),
        sha256: createHash('sha256').update(storedEnvelope).digest('hex'),
    });
    expect(receiptEnvelope.meta).toEqual({
        operation_id: 'topics.list',
        status: 200,
        request_id: 'req_output_receipt',
        externalized: true,
    });
    expect(receiptEnvelope).not.toHaveProperty('next_steps');
    expect(io.stderr).toEqual([]);
});
