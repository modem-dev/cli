import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const packageRoot = path.resolve(import.meta.dirname, '..');
const builtExecutablePath = path.join(packageRoot, 'dist/modem.js');
const packageManifestSchema = z.object({
    version: z.string(),
    files: z.array(z.string()),
    dependencies: z.record(z.string(), z.string()),
    publishConfig: z.object({
        access: z.string(),
        tag: z.string().optional(),
    }),
    scripts: z.record(z.string(), z.string()),
    modem: z.object({ commandSpecVersion: z.string() }),
});

/** Parses the package manifest before build and publish tests inspect its fields. */
function readPackageManifest() {
    return packageManifestSchema.parse(JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')));
}

/** Runs the built bootstrap with a deterministic HTTP failure injected before its module loads. */
function runBuiltRawApiFailure(body: Uint8Array, apiKey = 'modem_process_test_key', contentType = 'application/json') {
    const home = mkdtempSync(path.join(tmpdir(), 'modem-process-test-'));
    const bootstrapScript = `
globalThis.fetch = async () => new Response(Uint8Array.from(${JSON.stringify([...body])}), {
  status: 500,
  headers: { 'Content-Type': ${JSON.stringify(contentType)} },
});
process.argv = [process.execPath, 'modem', 'api', 'GET', '/failure'];
await import(${JSON.stringify(pathToFileURL(builtExecutablePath).href)});
`;
    try {
        return spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrapScript], {
            cwd: packageRoot,
            env: { HOME: home, MODEM_API_KEY: apiKey },
        });
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}

describe('published CLI executable', () => {
    // An esbuild bundle, against a 10s default hook budget on a runner already at ~18s for a pack.
    beforeAll(() => {
        execFileSync(process.execPath, [path.join(packageRoot, 'scripts/build-package.mjs')], { cwd: packageRoot });
    }, 120_000);

    afterAll(() => {
        rmSync(path.dirname(builtExecutablePath), { recursive: true, force: true });
    });

    it('runs the compiled node_modules-safe entrypoint at the package version', () => {
        const packageMetadata = readPackageManifest();
        const stdout = execFileSync(process.execPath, [builtExecutablePath, '--version'], { cwd: packageRoot, encoding: 'utf8' });

        expect(stdout).toBe(`${packageMetadata.version}\n`);
    });

    it('builds its commands from the spec inlined in the executable', () => {
        const home = mkdtempSync(path.join(tmpdir(), 'modem-process-test-'));
        try {
            const stdout = execFileSync(process.execPath, [builtExecutablePath, 'commands', 'list', 'topics'], {
                cwd: home,
                encoding: 'utf8',
                env: { HOME: home },
            });

            expect(JSON.parse(stdout)).toMatchObject({
                ok: true,
                data: { actions: expect.arrayContaining([expect.objectContaining({ command: 'topics list' })]) },
                meta: { catalog_source: 'bundled_openapi' },
            });
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('preserves raw HTTP failure bytes through the process bootstrap and exits nonzero', () => {
        const rawBody = Uint8Array.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d, 0x0a]);
        const result = runBuiltRawApiFailure(rawBody, undefined, 'text/plain; charset=windows-1252');

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stdout).toEqual(Buffer.from(rawBody));
        expect(result.stderr).toEqual(Buffer.alloc(0));
    });

    it('emits one safe envelope when malformed raw HTTP failure JSON encodes a request secret', () => {
        const apiKey = 'modem_process_secret';
        const encodedSecret = [...apiKey].map((character) => `\\u${character.codePointAt(0)?.toString(16).padStart(4, '0')}`).join('');
        const result = runBuiltRawApiFailure(Buffer.from(`{"message":"${encodedSecret}"`), apiKey);

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stderr).toEqual(Buffer.alloc(0));
        const stdout = result.stdout.toString('utf8');
        expect(JSON.parse(stdout)).toMatchObject({
            protocol_version: '1',
            ok: false,
            error: { retryable: true },
        });
        expect(stdout).not.toContain(apiKey);
        expect(stdout).not.toContain(encodedSecret);
    });

    it('emits one safe envelope when alternate-encoding raw bytes contain a request secret', () => {
        const apiKey = 'modem_utf16_secret';
        const result = runBuiltRawApiFailure(Buffer.from(`Rejected ${apiKey}`, 'utf16le'), apiKey, 'text/plain; charset=utf-16le');

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stderr).toEqual(Buffer.alloc(0));
        const stdout = result.stdout.toString('utf8');
        expect(JSON.parse(stdout)).toMatchObject({ protocol_version: '1', ok: false });
        expect(stdout).not.toContain(apiKey);
    });

    it('fails closed for charset-free binary failure bytes whose encoding is ambiguous', () => {
        const apiKey = 'modem_binary_secret';
        const result = runBuiltRawApiFailure(Buffer.from(`Rejected ${apiKey}`, 'utf16le'), apiKey, 'application/octet-stream');

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stderr).toEqual(Buffer.alloc(0));
        expect(JSON.parse(result.stdout.toString('utf8'))).toMatchObject({ protocol_version: '1', ok: false });
    });
});

describe('publishable package', () => {
    it('uses registry versions that npm and pnpm can both publish', () => {
        const manifest = readPackageManifest();

        expect(Object.values(manifest.dependencies)).not.toContainEqual(expect.stringMatching(/^(?:catalog|workspace):/));
        expect(manifest.version).not.toContain('-');
        expect(manifest.publishConfig).toEqual({ access: 'public' });
        expect(manifest.scripts.prepublishOnly).toBeUndefined();
        expect(manifest.scripts.release).toBe('pnpm run verify:pack && pnpm publish --access public');
        expect(Object.keys(manifest.scripts).filter((scriptName) => scriptName.startsWith('release'))).toEqual(['release']);
        expect(manifest.modem.commandSpecVersion).toBe('2');
    });

    it('ships every artifact the packed CLI needs at runtime, and verifies a clean consumer install', () => {
        const manifest = readPackageManifest();
        // An installed copy has no source checkout: the bundled entrypoint and the agent skill have
        // to be in `files`. The OpenAPI spec is inlined into the entrypoint, so its source file is not.
        expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'skills']));
        expect(manifest.files).not.toContain('openapi');

        // The end-to-end pack/install check runs `npm pack`, then installs the generated tarball in
        // an otherwise empty production-only consumer project. It stays separate from the test runner
        // because packing runs the full prepack and the production install uses pnpm's shared store.
        expect(existsSync(path.join(packageRoot, 'scripts/verify-pack.mjs'))).toBe(true);
        expect(manifest.scripts['verify:pack']).toContain('verify-pack.mjs');
        const verifier = readFileSync(path.join(packageRoot, 'scripts/verify-pack.mjs'), 'utf8');
        expect(verifier).toContain("['pnpm', 'install', '--prod', '--ignore-scripts', '--prefer-offline']");
        expect(verifier).toContain("'node_modules', '.bin', 'modem'");
        expect(verifier).toContain("'skills/modem-cli/SKILL.md'");
    });
});
