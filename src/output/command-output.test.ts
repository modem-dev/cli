import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import { createTestCliIo } from '../core/test-cli-io.ts';
import type { CliHttpResponse } from '../http/http-contracts.ts';
import { createCliFailureEnvelope } from './cli-output.ts';
import { externalizeCliFailureEnvelope, reserveRawCommandOutput, writeBoundedCommandPayload } from './command-output.ts';

const HOSTILE_PATH_CONTROL = '\u009b';
const successArtifactEnvelopeSchema = z.object({
    data: z.object({ artifact: z.object({ path: z.string(), automatic: z.boolean(), byte_count: z.number(), sha256: z.string() }) }),
    meta: z.record(z.string(), z.unknown()),
});

function successfulResponse(): CliHttpResponse {
    return {
        status: 200,
        headers: new Headers({ 'Request-Id': 'req_output_receipt' }),
        rawText: '',
        parsedBody: undefined,
    };
}

function expectRawReceiptPathRendering(stdout: string, expectedPath: string, stdoutIsTTY: boolean): void {
    expect(JSON.parse(stdout)).toMatchObject({ path: expectedPath });
    expect(stdout).toContain(stdoutIsTTY ? '\\u009b' : HOSTILE_PATH_CONTROL);
    expect(stdout).not.toContain(stdoutIsTTY ? HOSTILE_PATH_CONTROL : '\\u009b');
}

it('uses pretty-printed bytes when deciding whether to externalize an interactive failure', async () => {
    const envelope = createCliFailureEnvelope(
        new CliExit('batch failed', 1, {
            safeDetails: { items: Array.from({ length: 20 }, (_value, index) => ({ index, value: 'item' })) },
        }),
    );
    const compactBytes = Buffer.byteLength(JSON.stringify(envelope));
    const prettyBytes = Buffer.byteLength(JSON.stringify(envelope, undefined, 2));
    const outputBudget = Math.floor((compactBytes + prettyBytes) / 2);
    expect(prettyBytes).toBeGreaterThan(outputBudget);
    expect(compactBytes).toBeLessThanOrEqual(outputBudget);

    const prettyIo = createTestCliIo({ stdoutIsTTY: true, env: { MODEM_OUTPUT_BUDGET_BYTES: String(outputBudget) } });
    const receipt = await externalizeCliFailureEnvelope(prettyIo, envelope);
    expect(receipt).toMatchObject({ automatic: true });

    const compactIo = createTestCliIo({ stdoutIsTTY: true, env: { MODEM_OUTPUT_BUDGET_BYTES: String(outputBudget) } });
    await expect(externalizeCliFailureEnvelope(compactIo, envelope, 'json')).resolves.toBeUndefined();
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
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            format: 'raw',
            next_steps: [{ argv: expect.arrayContaining(['--artifact-format', 'raw']) }],
        });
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
    });
    expect(receiptEnvelope).not.toHaveProperty('next_steps');
    expect(io.stderr).toEqual([]);
});
