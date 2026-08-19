import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import { createTestCliIo } from '../core/test-cli-io.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import { createModemCliCommand } from './api-command.ts';

const artifactReadResultSchema = z.object({
    protocol_version: z.literal('1'),
    ok: z.literal(true),
    data: z.object({
        artifact: z.object({
            path: z.string(),
            format: z.enum(['json', 'jsonl', 'raw']),
            sha256: z.string(),
            hash_valid: z.boolean().nullable(),
            verified_identity: z.string().nullable(),
        }),
        chunk: z.object({
            cursor: z.number(),
            content: z.string(),
            encoding: z.enum(['utf8', 'base64']),
            byte_count: z.number(),
            next_cursor: z.number().nullable(),
            complete: z.boolean(),
        }),
    }),
    meta: z.object({ operation_id: z.literal('artifact.read') }),
});

describe('modem artifact read', () => {
    it('returns bounded content, full-file integrity, and an executable continuation', async () => {
        const contents = '{"records":[1,2,3,4]}';
        const sha256 = createHash('sha256').update(contents).digest('hex');
        const io = createTestCliIo({ env: { MODEM_OUTPUT_BUDGET_BYTES: '1' }, files: { 'result.json': contents } });
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'artifact',
            'read',
            'result.json',
            '--max-bytes',
            '8',
            '--cursor',
            '0',
            '--sha256',
            sha256,
            '--format',
            'json',
        ]);

        const payload: unknown = JSON.parse(io.stdout.join(''));
        const result = artifactReadResultSchema.parse(payload);
        expect(result.data.artifact).toMatchObject({ sha256, hash_valid: true });
        expect(result.data.chunk).toEqual({
            cursor: 0,
            content: '{"record',
            encoding: 'utf8',
            byte_count: 8,
            next_cursor: 8,
            complete: false,
        });
        expect(payload).not.toHaveProperty('next_steps');
        expect([...io.files.keys()]).toEqual(['/workspace/result.json']);
    });

    it('fails closed on a mismatched hash and a symlink target', async () => {
        const io = createTestCliIo({ files: { 'result.json': '{"ok":true}' } });
        await io.symlinkDirectory('result.json', '/workspace/result-link.json');
        const command = createModemCliCommand({ io, fetchImplementation: async () => new Response() });

        await expect(
            command.parseAsync(['node', 'modem', 'artifact', 'read', 'result.json', '--sha256', '0'.repeat(64), '--format', 'json']),
        ).rejects.toMatchObject({ code: 'CLI_ARTIFACT_HASH_MISMATCH' } satisfies Partial<CliExit>);
        await expect(
            command.parseAsync(['node', 'modem', 'artifact', 'read', 'result-link.json', '--format', 'json']),
        ).rejects.toMatchObject({ code: 'CLI_ARTIFACT_SYMLINK_REJECTED' } satisfies Partial<CliExit>);
    });

    it('returns a digest and chunk from the same real-file read pass', async () => {
        const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'modem-cli-artifact-read-pass-'));
        const artifactPath = path.join(temporaryDirectory, 'result.json');
        const originalContents = '{"state":"original"}';
        const replacementContents = '{"state":"replaced"}';
        const originalSha256 = createHash('sha256').update(originalContents).digest('hex');
        await writeFile(artifactPath, originalContents);
        const fixedTimestamp = new Date('2020-01-01T00:00:00.000Z');
        await utimes(artifactPath, fixedTimestamp, fixedTimestamp);
        const initialStats = await stat(artifactPath);
        const probeHandle = await open(artifactPath, 'r');
        type ArtifactFileRead = (
            this: typeof probeHandle,
            buffer: Buffer,
            offset: number,
            length: number,
            position: number | null,
        ) => ReturnType<typeof probeHandle.read>;
        // SAFETY: The prototype comes directly from a real FileHandle fixture, and this test patches only its buffer-read overload.
        const fileHandlePrototype = Object.getPrototypeOf(probeHandle) as { read: ArtifactFileRead };
        await probeHandle.close();
        const originalRead = fileHandlePrototype.read;
        let replacedAfterHashPass = false;
        fileHandlePrototype.read = async function readArtifactChunkAfterHash(buffer, offset, length, position) {
            if (!replacedAfterHashPass && length === originalContents.length) {
                replacedAfterHashPass = true;
                await writeFile(artifactPath, replacementContents);
                await utimes(artifactPath, initialStats.atime, initialStats.mtime);
            }
            return originalRead.call(this, buffer, offset, length, position);
        };

        const stdout: string[] = [];
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, writeStdout: (text: string) => stdout.push(text) };
        try {
            await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'artifact',
                'read',
                artifactPath,
                '--max-bytes',
                '20',
                '--format',
                'json',
            ]);

            const result = artifactReadResultSchema.parse(JSON.parse(stdout.join('')));
            expect(replacedAfterHashPass).toBe(false);
            expect(result.data.artifact.sha256).toBe(originalSha256);
            expect(result.data.chunk.content).toBe(originalContents);
        } finally {
            fileHandlePrototype.read = originalRead;
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    it('returns raw artifact chunks as accurately labeled base64 without UTF-8 decoding', async () => {
        const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'modem-cli-artifact-raw-'));
        const artifactPath = path.join(temporaryDirectory, 'response.bin');
        const rawBytes = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41]);
        await writeFile(artifactPath, rawBytes);
        const stdout: string[] = [];
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, writeStdout: (text: string) => stdout.push(text) };
        try {
            await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'artifact',
                'read',
                artifactPath,
                '--artifact-format',
                'raw',
                '--max-bytes',
                '4',
            ]);

            const result = artifactReadResultSchema.parse(JSON.parse(stdout.join('')));
            expect(result.data.artifact.format).toBe('raw');
            expect(result.data.chunk).toMatchObject({
                content: rawBytes.subarray(0, 4).toString('base64'),
                encoding: 'base64',
                byte_count: 4,
            });
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    it('preserves U+FEFF when a JSON continuation starts at that code point', async () => {
        const contents = `abcd\uFEFFtail`;
        const io = createTestCliIo({ files: { 'result.json': contents } });
        const firstCommand = createModemCliCommand({ io, fetchImplementation: async () => new Response() });
        await firstCommand.parseAsync(['node', 'modem', 'artifact', 'read', 'result.json', '--max-bytes', '4']);
        const first = artifactReadResultSchema.parse(JSON.parse(io.stdout.join('')));
        expect(first.data.chunk.next_cursor).toBe(4);

        io.stdout.length = 0;
        await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
            'node',
            'modem',
            'artifact',
            'read',
            first.data.artifact.path,
            '--max-bytes',
            '4',
            '--cursor',
            String(first.data.chunk.next_cursor),
            '--sha256',
            first.data.artifact.sha256,
            '--artifact-format',
            first.data.artifact.format,
        ]);
        const second = artifactReadResultSchema.parse(JSON.parse(io.stdout.join('')));
        expect(second.data.chunk).toMatchObject({ cursor: 4, content: '\uFEFFt', encoding: 'utf8' });
    });

    it('re-hashes the full file on continuation', async () => {
        const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'modem-cli-artifact-identity-'));
        const artifactPath = path.join(temporaryDirectory, 'result.json');
        await writeFile(artifactPath, JSON.stringify({ records: Array.from({ length: 10_000 }, (_, index) => index) }));
        const stdout: string[] = [];
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, writeStdout: (text: string) => stdout.push(text) };
        const probeHandle = await open(artifactPath, 'r');
        // SAFETY: This is the prototype of the real FileHandle fixture opened immediately above.
        const fileHandlePrototype = Object.getPrototypeOf(probeHandle) as {
            createReadStream: typeof probeHandle.createReadStream;
        };
        await probeHandle.close();
        const originalCreateReadStream = fileHandlePrototype.createReadStream;
        let wholeFileStreamCount = 0;
        try {
            // SAFETY: The wrapper preserves the real FileHandle method's receiver, options, and return value while counting calls.
            fileHandlePrototype.createReadStream = function countWholeFileStreams(this: typeof probeHandle, options) {
                wholeFileStreamCount += 1;
                return originalCreateReadStream.call(this, options);
            } as typeof probeHandle.createReadStream;

            await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'artifact',
                'read',
                artifactPath,
                '--max-bytes',
                '64',
            ]);
            const first = artifactReadResultSchema.parse(JSON.parse(stdout.join('')));
            expect(first.data.chunk.next_cursor).toBe(64);
            expect(first.data.artifact.verified_identity).not.toBeNull();
            expect(wholeFileStreamCount).toBe(1);

            stdout.length = 0;
            await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'artifact',
                'read',
                first.data.artifact.path,
                '--max-bytes',
                '64',
                '--cursor',
                String(first.data.chunk.next_cursor),
                '--sha256',
                first.data.artifact.sha256,
                '--artifact-format',
                first.data.artifact.format,
                '--verified-identity',
                first.data.artifact.verified_identity!,
            ]);
            const second = artifactReadResultSchema.parse(JSON.parse(stdout.join('')));
            expect(wholeFileStreamCount).toBe(2);
            expect(second.data.chunk.cursor).toBe(first.data.chunk.next_cursor);
            expect(second.data.artifact).toMatchObject({ sha256: first.data.artifact.sha256, hash_valid: true });
        } finally {
            fileHandlePrototype.createReadStream = originalCreateReadStream;
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    it('rejects a forged verified-identity receipt that matches inode stats but carries a false digest', async () => {
        const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'modem-cli-artifact-forged-identity-'));
        const artifactPath = path.join(temporaryDirectory, 'result.json');
        const contents = '{"value":"authentic-bytes"}';
        await writeFile(artifactPath, contents);
        const fileStats = await stat(artifactPath, { bigint: true });
        const actualSha256 = createHash('sha256').update(contents).digest('hex');
        const forgedSha256 = actualSha256 === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64);
        const forgedReceipt = Buffer.from(
            JSON.stringify({
                version: 1,
                path: artifactPath,
                dev: fileStats.dev.toString(),
                ino: fileStats.ino.toString(),
                size: fileStats.size.toString(),
                mtime_ns: fileStats.mtimeNs.toString(),
                ctime_ns: fileStats.ctimeNs.toString(),
                sha256: forgedSha256,
            }),
        ).toString('base64url');
        const stdout: string[] = [];
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, writeStdout: (text: string) => stdout.push(text) };
        try {
            await expect(
                createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                    'node',
                    'modem',
                    'artifact',
                    'read',
                    artifactPath,
                    '--max-bytes',
                    '8',
                    '--cursor',
                    '0',
                    '--sha256',
                    forgedSha256,
                    '--verified-identity',
                    forgedReceipt,
                    '--format',
                    'json',
                ]),
            ).rejects.toMatchObject({ code: 'CLI_ARTIFACT_HASH_MISMATCH' } satisfies Partial<CliExit>);
            expect(stdout.join('')).not.toMatch(/"hash_valid"\s*:\s*true/);
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });

    it('rejects a continuation after same-path bytes change even when mtime and size are restored', async () => {
        const temporaryDirectory = await mkdtemp(path.join(tmpdir(), 'modem-cli-artifact-change-'));
        const artifactPath = path.join(temporaryDirectory, 'result.json');
        const originalContents = '{"value":"aaaa"}';
        await writeFile(artifactPath, originalContents);
        const originalStats = await stat(artifactPath);
        const stdout: string[] = [];
        const processIo = createProcessCliIo(() => undefined);
        const io = { ...processIo, writeStdout: (text: string) => stdout.push(text) };
        try {
            await createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                'node',
                'modem',
                'artifact',
                'read',
                artifactPath,
                '--max-bytes',
                '4',
            ]);
            const first = artifactReadResultSchema.parse(JSON.parse(stdout.join('')));
            await writeFile(artifactPath, '{"value":"bbbb"}');
            await utimes(artifactPath, originalStats.atime, originalStats.mtime);

            await expect(
                createModemCliCommand({ io, fetchImplementation: async () => new Response() }).parseAsync([
                    'node',
                    'modem',
                    'artifact',
                    'read',
                    first.data.artifact.path,
                    '--max-bytes',
                    '4',
                    '--cursor',
                    String(first.data.chunk.next_cursor),
                    '--sha256',
                    first.data.artifact.sha256,
                    '--artifact-format',
                    first.data.artifact.format,
                ]),
            ).rejects.toMatchObject({ code: 'CLI_ARTIFACT_HASH_MISMATCH' } satisfies Partial<CliExit>);
        } finally {
            await rm(temporaryDirectory, { recursive: true, force: true });
        }
    });
});
