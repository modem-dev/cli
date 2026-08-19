import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CliExit, routeJsonlStreamFailure } from '../core/cli-errors.ts';
import { createTestCliIo } from '../core/test-cli-io.ts';
import {
    createCommanderOutput,
    createProcessCliIo,
    directoryLinkType,
    writeCliFailure,
    writeCliSuccess,
    writeSuccessfulCliResponse,
} from './cli-output.ts';

describe('CLI output', () => {
    const response = {
        status: 200,
        headers: new Headers({ 'Request-Id': 'req_1' }),
        rawText: '{"ok":true}',
        parsedBody: { ok: true },
    };

    it('writes the standard success envelope compactly for non-TTY callers with no informational stderr', () => {
        const io = createTestCliIo();

        writeCliSuccess(io, null, { operation_id: 'topics.delete', status: 204 });

        expect(io.stdout.join('')).toBe(
            '{"protocol_version":"1","ok":true,"data":null,"meta":{"operation_id":"topics.delete","status":204}}\n',
        );
        expect(JSON.parse(io.stdout.join(''))).not.toHaveProperty('next_steps');
        expect(io.stderr).toEqual([]);
    });

    it('normalizes an absent primary result to an explicit null data field', () => {
        const io = createTestCliIo();

        writeCliSuccess(io, undefined, { operation_id: 'no-result' });

        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: true,
            data: null,
            meta: { operation_id: 'no-result' },
        });
    });

    it('writes the same standard success envelope prettily for an interactive stdout', () => {
        const io = createTestCliIo({ stdoutIsTTY: true });
        const envelope = {
            protocol_version: '1',
            ok: true,
            data: { id: 'topic-1' },
            meta: { operation_id: 'topics.get' },
        };

        writeCliSuccess(io, envelope.data, envelope.meta);

        expect(io.stdout.join('')).toBe(`${JSON.stringify(envelope, undefined, 2)}\n`);
        expect(io.stderr).toEqual([]);
    });

    it('pretty prints JSON for a stdout TTY without informational stderr', () => {
        const io = createTestCliIo({ stdoutIsTTY: true });
        writeSuccessfulCliResponse(io, response, undefined);
        expect(io.stdout.join('')).toBe('{\n  "ok": true\n}\n');
        expect(io.stderr).toEqual([]);
    });

    it('makes terminal response bodies inert while preserving piped bytes', () => {
        const hostileResponse = {
            status: 200,
            headers: new Headers({ 'Request-Id': 'req\u001B]8;;https://evil.test\u0007link' }),
            rawText: 'before\u001B[2Jafter\rreplace',
            parsedBody: undefined,
        };
        const terminalIo = createTestCliIo({ stdoutIsTTY: true });
        writeSuccessfulCliResponse(terminalIo, hostileResponse, undefined);
        expect(terminalIo.stdout.join('')).toBe('before\\u001b[2Jafter\\u000dreplace\n');
        expect(terminalIo.stderr).toEqual([]);
        expect(`${terminalIo.stdout.join('')}${terminalIo.stderr.join('')}`).not.toContain('\u001B');

        const pipedIo = createTestCliIo();
        writeSuccessfulCliResponse(pipedIo, hostileResponse, undefined);
        expect(pipedIo.stdout.join('')).toBe('before\u001B[2Jafter\rreplace\n');
    });

    it('escapes C1 controls in structured JSON while preserving the parsed value', () => {
        const io = createTestCliIo({ stdoutIsTTY: true });
        writeSuccessfulCliResponse(
            io,
            {
                status: 200,
                headers: new Headers(),
                rawText: '{"value":"\u009B"}',
                parsedBody: { value: '\u009B' },
            },
            'json',
        );

        expect(io.stdout.join('')).not.toContain('\u009B');
        expect(io.stdout.join('')).toContain('\\u009b');
        expect(JSON.parse(io.stdout.join(''))).toEqual({ value: '\u009B' });
    });

    it('preserves compact response text for piped output and explicit json', () => {
        const pipedIo = createTestCliIo();
        writeSuccessfulCliResponse(pipedIo, response, undefined);
        expect(pipedIo.stdout.join('')).toBe('{"ok":true}\n');

        const jsonIo = createTestCliIo({ stdoutIsTTY: true });
        writeSuccessfulCliResponse(jsonIo, response, 'json');
        expect(jsonIo.stdout.join('')).toBe('{"ok":true}\n');
    });

    it('keeps successful JSON and JSONL output terminated by exactly one newline', () => {
        const jsonIo = createTestCliIo();
        writeSuccessfulCliResponse(jsonIo, { ...response, rawText: '{"ok":true}\n\n', parsedBody: undefined }, 'json');
        expect(jsonIo.stdout.join('')).toBe('{"ok":true}\n');

        const jsonLinesIo = createTestCliIo();
        writeSuccessfulCliResponse(jsonLinesIo, response, 'jsonl');
        expect(jsonLinesIo.stdout.join('')).toBe('{"ok":true}\n');
    });

    it('writes default failures compactly to stdout with transport facts in meta', () => {
        const io = createTestCliIo({ env: { NO_COLOR: '1' }, stderrIsTTY: true });
        writeCliFailure(
            io,
            new CliExit('request failed', 3, {
                status: 422,
                requestId: 'req_2',
            }),
        );
        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: false,
            data: null,
            error: { code: 'CLI_USAGE_ERROR', message: 'request failed', retryable: false, details: {} },
            meta: { status: 422, request_id: 'req_2' },
        });
        expect(io.stderr).toEqual([]);
    });

    it('pretty prints a default failure for an interactive stdout without duplicating prose to stderr', () => {
        const io = createTestCliIo({ stdoutIsTTY: true, stderrIsTTY: true });
        writeCliFailure(io, new CliExit('resource missing', 4, { code: 'CLI_RESOURCE_NOT_FOUND' }));

        expect(io.stdout.join('')).toBe(
            `${JSON.stringify(
                {
                    protocol_version: '1',
                    ok: false,
                    data: null,
                    error: {
                        code: 'CLI_RESOURCE_NOT_FOUND',
                        message: 'resource missing',
                        retryable: false,
                        details: {},
                    },
                    meta: {},
                },
                undefined,
                2,
            )}\n`,
        );
        expect(io.stderr).toEqual([]);
    });

    it('writes a structured JSON failure with argv-array recovery when requested', () => {
        const io = createTestCliIo();
        writeCliFailure(
            io,
            new CliExit('invalid input', 3, {
                code: 'CLI_INPUT_VALIDATION_FAILED',
                fieldIssues: [{ path: '/priority', message: 'must be equal to one of the allowed values', code: 'enum' }],
                nextSteps: [{ action: 'inspect_command_schema', argv: ['modem', 'describe', 'topics', 'update'] }],
            }),
            'json',
        );

        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: false,
            data: null,
            error: {
                code: 'CLI_INPUT_VALIDATION_FAILED',
                message: 'invalid input',
                retryable: false,
                details: {
                    field_issues: [{ path: '/priority', message: 'must be equal to one of the allowed values', code: 'enum' }],
                },
            },
            meta: {},
            next_steps: [{ action: 'inspect_command_schema', argv: ['modem', 'describe', 'topics', 'update'] }],
        });
        expect(io.stderr).toEqual([]);
    });

    it('retains non-object JSON diagnostics under the stable details body field', () => {
        const io = createTestCliIo();
        writeCliFailure(io, new CliExit('upstream failed', 1, { safeDetails: ['upstream unavailable'] }));

        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            error: { details: { body: ['upstream unavailable'] } },
        });
    });

    it('writes JSONL failures to stderr so a failure cannot masquerade as another streamed item', () => {
        const io = createTestCliIo();
        io.writeStdout('{"id":"item-1"}\n');
        writeCliFailure(
            io,
            routeJsonlStreamFailure(
                new CliExit('later page failed', 1, {
                    code: 'CLI_PAGE_FAILED',
                    retryable: true,
                    idempotencyKey: 'retry-key',
                }),
            ),
            'jsonl',
        );

        expect(io.stdout.join('')).toBe('{"id":"item-1"}\n');
        expect(JSON.parse(io.stderr.join(''))).toEqual({
            protocol_version: '1',
            ok: false,
            data: null,
            error: {
                code: 'CLI_PAGE_FAILED',
                message: 'later page failed',
                retryable: true,
                details: { idempotency_key: 'retry-key' },
            },
            meta: {},
        });
    });

    it('sanitizes JSONL failures only for a stderr TTY and preserves the U+009B value', () => {
        const error = routeJsonlStreamFailure(new CliExit('later page failed: \u009B', 1, { code: 'CLI_PAGE_FAILED' }));
        const ttyIo = createTestCliIo({ stderrIsTTY: true });
        writeCliFailure(ttyIo, error, 'jsonl');
        const ttyLine = ttyIo.stderr.join('');
        expect(ttyLine).not.toContain('\u009B');
        expect(ttyLine).toContain('\\u009b');
        expect(JSON.parse(ttyLine)).toMatchObject({ error: { message: 'later page failed: \u009B' } });

        const pipedIo = createTestCliIo();
        writeCliFailure(pipedIo, error, 'jsonl');
        const pipedLine = pipedIo.stderr.join('');
        expect(pipedLine).toContain('\u009B');
        expect(JSON.parse(pipedLine)).toMatchObject({ error: { message: 'later page failed: \u009B' } });
    });

    it('does not append a second failure envelope after a partial result payload was already written', () => {
        const io = createTestCliIo();
        io.writeStdout('{"results":[{"success":false}]}');
        writeCliFailure(io, new CliExit('partial failure', 1, { outputAlreadyWritten: true }), 'json');
        expect(io.stdout.join('')).toBe('{"results":[{"success":false}]}');
        expect(io.stderr).toEqual([]);
    });

    it('writes the same structured JSON failure envelope pretty-printed when format is pretty', () => {
        const io = createTestCliIo();
        writeCliFailure(
            io,
            new CliExit('invalid input', 3, {
                code: 'CLI_INPUT_VALIDATION_FAILED',
                status: 422,
                requestId: 'req_3',
                fieldIssues: [{ path: '/priority', message: 'must be equal to one of the allowed values', code: 'enum' }],
                nextSteps: [{ action: 'inspect_command_schema', argv: ['modem', 'describe', 'topics', 'update'] }],
            }),
            'pretty',
        );

        const expectedPayload = {
            protocol_version: '1',
            ok: false,
            data: null,
            error: {
                code: 'CLI_INPUT_VALIDATION_FAILED',
                message: 'invalid input',
                retryable: false,
                details: {
                    field_issues: [{ path: '/priority', message: 'must be equal to one of the allowed values', code: 'enum' }],
                },
            },
            meta: { status: 422, request_id: 'req_3' },
            next_steps: [{ action: 'inspect_command_schema', argv: ['modem', 'describe', 'topics', 'update'] }],
        };
        expect(io.stdout.join('')).toBe(`${JSON.stringify(expectedPayload, undefined, 2)}\n`);
        expect(io.stderr).toEqual([]);
    });

    it('makes hostile Commander diagnostics inert only on an interactive terminal', () => {
        const hostileDiagnostic = 'unknown command "bad\u001B]52;c;Y2xpcGJvYXJk\u0007\r\b\u009B"\n';
        const ttyIo = createTestCliIo({ stderrIsTTY: true });
        const ttyOutput = createCommanderOutput(ttyIo);
        if (ttyOutput.outputError === undefined || ttyOutput.writeErr === undefined) throw new Error('Commander output hooks are required');
        ttyOutput.outputError(hostileDiagnostic, ttyOutput.writeErr);
        expect(ttyIo.stderr.join('')).not.toContain('\u001B');
        expect(ttyIo.stderr.join('')).not.toContain('\r');
        expect(ttyIo.stderr.join('')).not.toContain('\b');
        expect(ttyIo.stderr.join('')).not.toContain('\u009B');
        expect(ttyIo.stderr.join('')).toContain('\\u001b]52');
        expect(ttyIo.stderr.join('')).toContain('\\u000d\\u0008\\u009b');

        const pipedIo = createTestCliIo();
        const pipedOutput = createCommanderOutput(pipedIo);
        if (pipedOutput.outputError === undefined || pipedOutput.writeErr === undefined) {
            throw new Error('Commander output hooks are required');
        }
        pipedOutput.outputError(hostileDiagnostic, pipedOutput.writeErr);
        expect(pipedIo.stderr.join('')).toBe(hostileDiagnostic);
    });
});

// These drive the real `spawn`, not the fake IO — the bugs here live entirely in the process boundary.
describe('CLI child processes', () => {
    const io = createProcessCliIo(() => undefined);

    it('reports a child that never exits as unavailable instead of waiting forever', async () => {
        const startedAt = Date.now();
        const result = await io.runCommand('sleep', ['30'], { timeoutMs: 250 });

        expect(result).toMatchObject({ code: null, termination: 'timeout' });
        expect(Date.now() - startedAt).toBeLessThan(10_000);
    });

    it('writes bounded stdin to a child process without a shell', async () => {
        const result = await io.runCommand(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
            stdin: '{"ok":true}',
            maximumOutputBytes: 100,
        });

        expect(result).toEqual({ code: 0, stdout: '{"ok":true}', stderr: '' });
    });

    it('replaces rather than extends the inherited child environment', async () => {
        const result = await io.runCommand(
            process.execPath,
            ['-e', 'process.stdout.write(`${process.env.MODEM_CHILD_ENV}:${process.env.PATH ?? "missing"}`)'],
            { env: { MODEM_CHILD_ENV: 'isolated' } },
        );

        expect(result).toEqual({ code: 0, stdout: 'isolated:missing', stderr: '' });
    });

    it('retains the launch error code for a missing executable', async () => {
        const result = await io.runCommand('modem-command-that-does-not-exist', []);

        expect(result).toMatchObject({ code: null, termination: 'spawn_error', errorCode: 'ENOENT' });
    });
});

// Directory links are the skill install mechanism, so their platform behaviour is the product.
describe('CLI directory links', () => {
    const io = createProcessCliIo(() => undefined);

    it('links directories with a junction on Windows, where a directory symlink needs elevation', () => {
        // Windows fails `symlink(..., 'dir')` with EPERM unless the process is elevated or Developer
        // Mode is on, which would make `skill install` unusable for an ordinary user.
        expect(directoryLinkType('win32')).toBe('junction');
        expect(directoryLinkType('darwin')).toBe('dir');
        expect(directoryLinkType('linux')).toBe('dir');
    });

    it('creates, reports, and removes a directory link without touching the directory it points at', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-cli-link-'));
        const target = path.join(root, 'skills', 'modem-cli');
        const linkPath = path.join(root, 'installed');
        await io.mkdir(target);
        await io.writeFile(path.join(target, 'SKILL.md'), 'contents');

        await io.symlinkDirectory(target, linkPath);
        expect(await io.inspectPath(linkPath)).toMatchObject({ kind: 'symlink' });

        await io.removeDirectoryLink(linkPath);
        expect(await io.inspectPath(linkPath)).toEqual({ kind: 'missing' });
        // The link is gone; the skill directory it pointed at is not.
        expect(await io.readFile(path.join(target, 'SKILL.md'))).toBe('contents');

        await rm(root, { recursive: true, force: true });
    });
});
