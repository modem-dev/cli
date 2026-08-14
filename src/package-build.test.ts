import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const packageRoot = path.resolve(import.meta.dirname, '..');
const builtExecutablePath = path.join(packageRoot, 'dist/modem.js');

describe('published CLI executable', () => {
    // An esbuild bundle, against a 10s default hook budget on a runner already at ~18s for a pack.
    beforeAll(() => {
        execFileSync(process.execPath, [path.join(packageRoot, 'scripts/build-package.mjs')], { cwd: packageRoot });
    }, 120_000);

    afterAll(() => {
        rmSync(path.dirname(builtExecutablePath), { recursive: true, force: true });
    });

    it('runs the compiled node_modules-safe entrypoint at the package version', () => {
        const packageMetadata = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { version: string };
        const stdout = execFileSync(process.execPath, [builtExecutablePath, '--version'], { cwd: packageRoot, encoding: 'utf8' });

        expect(stdout).toBe(`${packageMetadata.version}\n`);
    });
});

describe('publishable package', () => {
    it('uses registry versions that npm and pnpm can both publish', () => {
        const manifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
            readonly dependencies: Readonly<Record<string, string>>;
            readonly scripts: Readonly<Record<string, string>>;
        };

        expect(Object.values(manifest.dependencies)).not.toContainEqual(expect.stringMatching(/^(?:catalog|workspace):/));
        expect(manifest.scripts.prepublishOnly).toBeUndefined();
        expect(manifest.scripts['release:next']).toMatch(/^pnpm run verify:pack && pnpm publish/);
    });

    it('ships every artifact the packed CLI needs at runtime, and verifies a clean consumer install', () => {
        const manifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
            readonly files: readonly string[];
            readonly scripts: Readonly<Record<string, string>>;
        };
        // An installed copy has no source checkout: the bundled entrypoint, the OpenAPI
        // artifact its resource commands are derived from, and the agent skill all have to be in
        // `files`, or the CLI exits CLI_CATALOG_UNAVAILABLE before it can do anything.
        expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'openapi', 'skills']));

        // The end-to-end pack/install check runs `pnpm pack`, then installs the generated tarball in
        // an otherwise empty production-only consumer project. It stays separate from the test runner
        // because packing runs the full prepack and the production install uses pnpm's shared store.
        expect(existsSync(path.join(packageRoot, 'scripts/verify-pack.mjs'))).toBe(true);
        expect(manifest.scripts['verify:pack']).toContain('verify-pack.mjs');
        const verifier = readFileSync(path.join(packageRoot, 'scripts/verify-pack.mjs'), 'utf8');
        expect(verifier).toContain("['pnpm', 'install', '--prod', '--ignore-scripts', '--prefer-offline']");
        expect(verifier).toContain("'node_modules', '.bin', 'modem'");
        expect(verifier).toContain("'openapi/openapi.json'");
        expect(verifier).toContain("'skills/modem-cli/SKILL.md'");
    });
});
