import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProcessCliIo } from './cli-output.ts';
import { calculateRecoveryInputSha256, RECOVERY_ARTIFACT_RETENTION_MS } from './recovery-input.ts';
import { resolveApiRequestBody } from './request-body.ts';
import { createTestCliIo } from './test-cli-io.ts';

describe('resolveApiRequestBody', () => {
    it('preserves literal, file, and stdin body text', async () => {
        const io = createTestCliIo({ files: { 'body.json': '{ "file": true }\n' }, stdin: '{"stdin":true}\n' });

        await expect(resolveApiRequestBody('{"literal":true}', 'POST', new Headers(), io)).resolves.toBe('{"literal":true}');
        await expect(resolveApiRequestBody('@body.json', 'POST', new Headers(), io)).resolves.toBe('{ "file": true }\n');
        await expect(resolveApiRequestBody('-', 'POST', new Headers(), io)).resolves.toBe('{"stdin":true}\n');
    });

    it('sets JSON content type only for validated implicit JSON', async () => {
        const implicitHeaders = new Headers();
        await resolveApiRequestBody('{}', 'POST', implicitHeaders, createTestCliIo());
        expect(implicitHeaders.get('Content-Type')).toBe('application/json');

        const explicitHeaders = new Headers({ 'Content-Type': 'text/plain' });
        await expect(resolveApiRequestBody('not json', 'POST', explicitHeaders, createTestCliIo())).resolves.toBe('not json');
        expect(explicitHeaders.get('Content-Type')).toBe('text/plain');
    });

    it('binds replayed body files to the reviewed digest', async () => {
        const io = createTestCliIo({ files: { 'body.json': '{"reviewed":true}' } });
        const expectedSha256 = calculateRecoveryInputSha256('{"reviewed":true}');

        await expect(resolveApiRequestBody('@body.json', 'POST', new Headers(), io, expectedSha256)).resolves.toBe(
            '{"reviewed":true}',
        );
        io.files.set('/workspace/body.json', '{"changed":true}');
        await expect(resolveApiRequestBody('@body.json', 'POST', new Headers(), io, expectedSha256)).rejects.toMatchObject({
            code: 'CLI_RECOVERY_INPUT_CHANGED',
        });
    });

    it('preserves the structured expired-artifact failure instead of flattening it to unreadable', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-expired-body-'));
        const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = root;
        try {
            const replayDirectory = path.join(root, 'modem', 'replay');
            const artifactPath = path.join(replayDirectory, `${'b'.repeat(64)}.json`);
            await mkdir(replayDirectory, { recursive: true });
            await writeFile(artifactPath, '{}');
            const expiredAt = new Date(Date.now() - RECOVERY_ARTIFACT_RETENTION_MS - 1_000);
            await utimes(artifactPath, expiredAt, expiredAt);

            await expect(
                resolveApiRequestBody(`@${artifactPath}`, 'POST', new Headers(), createProcessCliIo(() => undefined)),
            ).rejects.toMatchObject({ code: 'CLI_RECOVERY_ARTIFACT_EXPIRED', exitCode: 3 });
        } finally {
            if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
            await rm(root, { recursive: true, force: true });
        }
    });

    it('does not add content type without a body', async () => {
        const headers = new Headers();
        await expect(resolveApiRequestBody(undefined, 'POST', headers, createTestCliIo())).resolves.toBeUndefined();
        expect(headers.has('Content-Type')).toBe(false);
    });

    it.each(['GET', 'HEAD'])('rejects a body on %s', async (method) => {
        await expect(resolveApiRequestBody('{}', method, new Headers(), createTestCliIo())).rejects.toThrow(
            `${method} requests cannot include a body`,
        );
    });

    it('fails locally for an empty or missing body file and invalid implicit JSON', async () => {
        await expect(resolveApiRequestBody('@', 'POST', new Headers(), createTestCliIo())).rejects.toThrow(
            'Body file path cannot be empty',
        );
        await expect(resolveApiRequestBody('@missing.json', 'POST', new Headers(), createTestCliIo())).rejects.toThrow(
            'Body file could not be read: missing.json',
        );
        await expect(resolveApiRequestBody('invalid', 'POST', new Headers(), createTestCliIo())).rejects.toThrow(
            'Request body must be valid JSON unless Content-Type is set explicitly',
        );
    });
});
