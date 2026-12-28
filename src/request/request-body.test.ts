import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTestCliIo } from '../core/test-cli-io.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import { MAX_REQUEST_INPUT_BYTES } from '../safety/bounded-text-input.ts';
import { resolveApiRequestBody } from './request-body.ts';

describe('resolveApiRequestBody', () => {
    it('preserves literal, file, and stdin body text', async () => {
        const io = createTestCliIo({ files: { 'body.json': '{ "file": true }\n' }, stdin: '{"stdin":true}\n' });

        await expect(resolveApiRequestBody('{"literal":true}', 'POST', new Headers(), io)).resolves.toBe('{"literal":true}');
        await expect(resolveApiRequestBody('@body.json', 'POST', new Headers(), io)).resolves.toBe('{ "file": true }\n');
        await expect(resolveApiRequestBody('-', 'POST', new Headers(), io)).resolves.toBe('{"stdin":true}\n');
    });

    it('accepts exact-limit raw stdin and rejects the next byte', async () => {
        const exactBody = 'a'.repeat(MAX_REQUEST_INPUT_BYTES);
        const headers = new Headers({ 'Content-Type': 'text/plain' });

        await expect(resolveApiRequestBody('-', 'POST', headers, createTestCliIo({ stdin: exactBody }))).resolves.toBe(exactBody);
        await expect(resolveApiRequestBody('-', 'POST', headers, createTestCliIo({ stdin: `${exactBody}a` }))).rejects.toMatchObject({
            code: 'CLI_REQUEST_INPUT_TOO_LARGE',
            exitCode: 3,
        });
    });

    it('validates implicit and declared JSON while preserving explicit non-JSON bodies', async () => {
        const implicitHeaders = new Headers();
        await resolveApiRequestBody('{}', 'POST', implicitHeaders, createTestCliIo());
        expect(implicitHeaders.get('Content-Type')).toBe('application/json');

        for (const contentType of ['application/json', 'application/vnd.modem+json; profile=test']) {
            const jsonHeaders = new Headers({ 'Content-Type': contentType });
            await expect(resolveApiRequestBody('{broken', 'POST', jsonHeaders, createTestCliIo())).rejects.toThrow(
                'Request body must be valid JSON for the selected Content-Type',
            );
        }

        const textHeaders = new Headers({ 'Content-Type': 'text/plain' });
        await expect(resolveApiRequestBody('not json', 'POST', textHeaders, createTestCliIo())).resolves.toBe('not json');
        expect(textHeaders.get('Content-Type')).toBe('text/plain');
    });

    it('preserves real process-IO refusals for unsuitable body files', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-body-file-'));
        const targetPath = path.join(root, 'target.json');
        const linkPath = path.join(root, 'link.json');
        const io = createProcessCliIo(() => undefined);
        try {
            await writeFile(targetPath, '{}');
            await symlink(targetPath, linkPath);

            await expect(resolveApiRequestBody(`@${linkPath}`, 'POST', new Headers(), io)).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_SYMLINK_REJECTED',
                exitCode: 3,
            });
            await expect(resolveApiRequestBody(`@${root}`, 'POST', new Headers(), io)).rejects.toMatchObject({
                code: 'CLI_REQUEST_INPUT_NOT_REGULAR_FILE',
                exitCode: 3,
            });
        } finally {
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
            'Request body must be valid JSON for the selected Content-Type',
        );
    });
});
