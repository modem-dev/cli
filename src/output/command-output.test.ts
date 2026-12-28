import { createHash } from 'node:crypto';
import { CliExit, createAppliedLocalStateOutputFailure, routeJsonlStreamFailure } from '../core/cli-errors.ts';
import { createTestCliIo, type TestCliIo } from '../core/test-cli-io.ts';
import type { CliHttpResponse } from '../http/http-contracts.ts';
import { createCliFailureEnvelope, createCliSuccessEnvelope } from './cli-output.ts';
import {
    assertCommandOutputWritable,
    reserveRawCommandOutput,
    writeCliFailureWithFallback,
    writeCommandPayload,
} from './command-output.ts';
import { writeRawApiResponse } from './raw-api-output.ts';

const HOSTILE_PATH_CONTROL = '\u009b';
/** Payload text far above any size a caller could mistake for a truncation limit. */
const LARGE_TEXT = 'x'.repeat(200_000);

function successfulResponse(): CliHttpResponse {
    return {
        status: 200,
        headers: new Headers({ 'Request-Id': 'req_output_receipt' }),
        rawText: '',
        parsedBody: undefined,
    };
}

/** Creates IO whose first stdout write fails, as a stream that recovers after one error would. */
function createFirstWriteFailingIo(): TestCliIo {
    const baseIo = createTestCliIo();
    let writeAttempts = 0;
    return {
        ...baseIo,
        writeStdout: (text: string) => {
            writeAttempts += 1;
            if (writeAttempts === 1) throw new Error('stdout write failed');
            baseIo.writeStdout(text);
        },
    };
}

function expectRawReceiptPathRendering(stdout: string, expectedPath: string, stdoutIsTTY: boolean): void {
    expect(JSON.parse(stdout)).toMatchObject({ path: expectedPath });
    expect(stdout).toContain(stdoutIsTTY ? '\\u009b' : HOSTILE_PATH_CONTROL);
    expect(stdout).not.toContain(stdoutIsTTY ? HOSTILE_PATH_CONTROL : '\\u009b');
}

it.each(['json', 'pretty'] as const)('writes a large %s success envelope whole to stdout and creates no file', async (format) => {
    const io = createTestCliIo();
    const payload = { value: LARGE_TEXT };

    await writeCommandPayload(io, { payload, meta: { operation_id: 'topics.list' }, format });

    expect(JSON.parse(io.stdout.join(''))).toEqual(createCliSuccessEnvelope(payload, { operation_id: 'topics.list' }));
    expect(io.files.size).toBe(0);
});

it('writes a large failure envelope whole to stdout and creates no file', () => {
    const io = createTestCliIo();
    const error = new CliExit('Batch request failed', 1, {
        code: 'CLI_BATCH_PARTIAL_FAILURE',
        safeDetails: { results: Array.from({ length: 5_000 }, (_value, index) => ({ index, error: 'not found' })) },
        nextStep: { action: 'list_commands', argv: ['modem', 'commands', 'list', 'topics'] },
    });

    const emittedFailure = writeCliFailureWithFallback(io, error, 'json');

    expect(emittedFailure).toBe(error);
    expect(io.stdout.join('')).toBe(`${JSON.stringify(createCliFailureEnvelope(error))}\n`);
    expect(Buffer.byteLength(io.stdout.join(''))).toBeGreaterThan(100_000);
    expect(io.files.size).toBe(0);
});

it('writes a large JSONL stream failure whole to stderr', () => {
    const io = createTestCliIo();
    const error = routeJsonlStreamFailure(
        new CliExit('Later page failed', 1, { code: 'CLI_PAGINATION_FAILED', safeDetails: { detail: LARGE_TEXT } }),
    );

    writeCliFailureWithFallback(io, error, 'jsonl');

    expect(io.stdout).toEqual([]);
    expect(JSON.parse(io.stderr.join(''))).toEqual(createCliFailureEnvelope(error));
    expect(io.files.size).toBe(0);
});

it('keeps applied local state when the first failure write throws', () => {
    const io = createFirstWriteFailingIo();
    const appliedFailure = createAppliedLocalStateOutputFailure(
        new CliExit('Credential receipt could not be written', 1, { code: 'CLI_OUTPUT_WRITE_FAILED' }),
        { local_state_outcome: 'applied', credential_state: 'stored' },
    );

    writeCliFailureWithFallback(io, appliedFailure);

    expect(JSON.parse(io.stdout.join(''))).toMatchObject({
        error: { code: 'CLI_OUTPUT_WRITE_FAILED', details: { local_state_outcome: 'applied', credential_state: 'stored' } },
    });
});

it('keeps the batch outcome classification when the first failure write throws', () => {
    const io = createFirstWriteFailingIo();
    const batch = { summary: { outcome: 'indeterminate', requested_count: 2 }, binding_reason: 'count_proof_mismatch' };
    const originalFailure = new CliExit('Batch mutation response cannot be bound to the original request', 1, {
        code: 'CLI_BATCH_RESPONSE_INDETERMINATE',
        safeDetails: { batch, request_outcome: 'applied' },
    });

    const emittedFailure = writeCliFailureWithFallback(io, originalFailure);

    expect(emittedFailure).toMatchObject({
        code: 'CLI_OUTPUT_WRITE_FAILED',
        safeDetails: { batch, request_outcome: 'applied' },
    });
});

it('keeps mutation recovery when the first failure write throws', () => {
    const io = createFirstWriteFailingIo();
    const originalFailure = new CliExit('Mutation outcome is unknown', 1, {
        code: 'CLI_NETWORK_REQUEST_FAILED',
        retryable: true,
        idempotencyKey: 'same-request-key',
        safeDetails: { request_outcome: 'unknown', idempotency_key: 'same-request-key' },
    });

    const emittedFailure = writeCliFailureWithFallback(io, originalFailure);

    expect(emittedFailure).toMatchObject({
        code: 'CLI_OUTPUT_WRITE_FAILED',
        retryable: true,
        idempotencyKey: 'same-request-key',
        safeDetails: { request_outcome: 'unknown', idempotency_key: 'same-request-key' },
    });
    expect(JSON.parse(io.stdout.join(''))).toMatchObject({
        error: {
            code: 'CLI_OUTPUT_WRITE_FAILED',
            message: expect.stringContaining('--idempotency-key same-request-key'),
            retryable: true,
            details: { request_outcome: 'unknown', idempotency_key: 'same-request-key' },
        },
    });
});

it('writes large jq output whole to stdout and creates no file', async () => {
    const transformed = `${JSON.stringify(LARGE_TEXT)}\n`;
    const io = createTestCliIo({ runCommand: () => ({ code: 0, stdout: transformed, stderr: '' }) });

    await writeCommandPayload(io, { payload: { value: LARGE_TEXT }, jq: '.data.value' });

    expect(io.stdout.join('')).toBe(transformed);
    expect(io.files.size).toBe(0);
});

it('writes exact jq stdout to an explicit output file without projecting its receipt', async () => {
    const transformed = '"topic-1"\n"topic-2"\n';
    const io = createTestCliIo({
        runCommand: () => ({ code: 0, stdout: transformed, stderr: '' }),
    });

    await writeCommandPayload(io, {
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

    await writeCommandPayload(io, { payload: [1, 2], jq: '.data[]' });
    await writeCommandPayload(io, { payload: [], jq: '.data[]' });

    expect(io.stdout.join('')).toBe('1\n2\n');
});

describe.each([
    { label: 'interactive stdout', stdoutIsTTY: true },
    { label: 'piped stdout', stdoutIsTTY: false },
])('command output receipts on $label', ({ stdoutIsTTY }) => {
    it('renders an ordinary output-file receipt safely without changing its JSON value', async () => {
        const outputFile = `ordinary-${HOSTILE_PATH_CONTROL}.json`;
        const expectedPath = `/workspace/${outputFile}`;
        const io = createTestCliIo({ stdoutIsTTY });

        await writeCommandPayload(io, {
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
                },
            },
            meta: { status: 200, request_id: 'req_output_receipt' },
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

it.each(['~/x.json', '~'])('refuses %s, which no shell expanded', async (outputFile) => {
    await expect(assertCommandOutputWritable(createTestCliIo(), outputFile)).rejects.toMatchObject({
        code: 'CLI_OUTPUT_PATH_INVALID',
        exitCode: 3,
        message: expect.stringContaining('write the home directory out in full'),
    });
});

it('sends response bytes to a pipe unchanged, and to a terminal as inert text', async () => {
    const bytes = new Uint8Array([0x1b, 0x5b, 0x32, 0x4a, 0xff]);
    const pipe = createTestCliIo();
    const terminal = createTestCliIo({ stdoutIsTTY: true });

    const response = {
        status: 200,
        headers: new Headers(),
        rawBytes: bytes,
        rawText: Buffer.from(bytes).toString('utf8'),
        parsedBody: undefined,
    };
    for (const io of [pipe, terminal]) await writeRawApiResponse(io, response, undefined);

    expect(pipe.stdoutBytes).toEqual([bytes]);
    expect(pipe.stdout).toEqual([]);
    expect(terminal.stdout.join('')).toBe('\\u001b[2J\uFFFD\n');
});
