import { createTestCliIo } from '../core/test-cli-io.ts';
import type { CliHttpResponse } from '../http/http-contracts.ts';
import { reserveRawCommandOutput, writeBoundedCommandPayload } from './command-output.ts';

const HOSTILE_PATH_CONTROL = '\u009b';

function successfulResponse(): CliHttpResponse {
    return {
        status: 200,
        headers: new Headers({ 'Request-Id': 'req_output_receipt' }),
        rawText: '',
        parsedBody: undefined,
    };
}

function expectReceiptPathRendering(stdout: string, expectedPath: string, stdoutIsTTY: boolean): void {
    expect(JSON.parse(stdout)).toMatchObject({ path: expectedPath });
    expect(stdout).toContain(stdoutIsTTY ? '\\u009b' : HOSTILE_PATH_CONTROL);
    expect(stdout).not.toContain(stdoutIsTTY ? HOSTILE_PATH_CONTROL : '\\u009b');
}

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

        expectReceiptPathRendering(io.stdout.join(''), expectedPath, stdoutIsTTY);
        expect(io.stderr.join('')).toBe('Status: 200  Request-Id: req_output_receipt\n');
    });

    it('renders a streamed raw receipt safely without changing its JSON value', async () => {
        const outputFile = `raw-${HOSTILE_PATH_CONTROL}.bin`;
        const expectedPath = `/workspace/${outputFile}`;
        const io = createTestCliIo({ stdoutIsTTY });
        const reservation = await reserveRawCommandOutput(io, outputFile);

        await reservation.write(new TextEncoder().encode('first'));
        await reservation.write(new TextEncoder().encode('-second'));
        await reservation.complete(successfulResponse());

        expect(io.files.get(expectedPath)).toBe('first-second');
        expectReceiptPathRendering(io.stdout.join(''), expectedPath, stdoutIsTTY);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            format: 'raw',
            next_steps: [{ argv: expect.arrayContaining(['--artifact-format', 'raw']) }],
        });
        expect(io.stderr.join('')).toBe('Status: 200  Request-Id: req_output_receipt\n');
    });
});
