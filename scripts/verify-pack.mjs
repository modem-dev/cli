#!/usr/bin/env node
/**
 * Packs the CLI exactly as publishing would and proves the tarball is installable and runnable.
 *
 * This is a release-time check rather than a unit test: it shells out to `pnpm pack`, which runs the
 * full `prepack` and takes the pnpm store lock, so it stays separate from the test suite. Run it
 * before `pnpm run release:next`; the two things it
 * catches are a published manifest npm cannot resolve, and a `files` list that omits an artifact the
 * CLI needs at runtime.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const packageRoot = path.resolve(import.meta.dirname, '..');
const workspace = mkdtempSync(path.join(tmpdir(), 'modem-cli-verify-pack-'));

/** Fails the whole check with a message naming what was expected, since there is no assertion library here. */
function check(condition, message) {
    if (condition) return;
    process.stderr.write(`verify-pack: ${message}\n`);
    rmSync(workspace, { recursive: true, force: true });
    process.exit(1);
}

try {
    // Resolve the repository's pinned package manager even when an unrelated global pnpm appears
    // first on PATH. Node 24 ships Corepack, and package.json supplies the exact pnpm version.
    const tarball = execFileSync('corepack', ['pnpm', 'pack', '--pack-destination', workspace], {
        cwd: packageRoot,
        encoding: 'utf8',
    })
        .trim()
        .split('\n')
        .at(-1);
    execFileSync('tar', ['xzf', String(tarball)], { cwd: workspace });
    const packageDirectory = path.join(workspace, 'package');
    const manifest = JSON.parse(readFileSync(path.join(packageDirectory, 'package.json'), 'utf8'));

    // Concrete registry specifiers keep both npm and pnpm publish paths installable. Catch any
    // workspace-only dependency protocol before it reaches a release.
    const unresolved = Object.entries(manifest.dependencies ?? {}).filter(
        ([, specifier]) => specifier.startsWith('catalog:') || specifier.startsWith('workspace:'),
    );
    check(unresolved.length === 0, `published dependencies npm cannot install: ${unresolved.map(([name]) => name).join(', ')}`);

    // Dependencies are linked rather than installed so this stays offline; what it proves is that the
    // packed layout is self-sufficient, with no source checkout to fall back on.
    symlinkSync(path.join(packageRoot, 'node_modules'), path.join(packageDirectory, 'node_modules'), 'junction');
    // A packed CLI that cannot start is the failure this exists to find, so report it as one rather
    // than letting the spawn throw a stack trace over the actual diagnosis.
    const run = (arguments_) => {
        try {
            return execFileSync(process.execPath, [path.join(packageDirectory, 'dist/modem.js'), ...arguments_], {
                cwd: packageDirectory,
                encoding: 'utf8',
                env: { ...process.env, HOME: workspace },
                timeout: 60_000,
            });
        } catch (error) {
            check(false, `packed CLI failed to run \`modem ${arguments_.join(' ')}\`:\n${error.stderr || error.message}`);
        }
    };

    check(run(['--version']).trim() === manifest.version, 'packed executable did not report the package version');
    check(run(['auth', 'login', '--help']).includes('--no-open'), 'packed CLI did not expose the manual auth-login browser control');
    // A catalog-derived command: without the bundled OpenAPI artifact this exits CLI_CATALOG_UNAVAILABLE.
    check(run(['topics', 'list', '--help']).includes('--limit'), 'packed OpenAPI artifact did not produce resource commands');
    check(
        run(['skill', 'path']).trim() === path.join(realpathSync(packageDirectory), 'skills/modem-cli'),
        'packed tarball did not ship the bundled agent skill',
    );

    process.stdout.write(`verify-pack: ${manifest.name}@${manifest.version} packs, installs, and runs\n`);
} finally {
    rmSync(workspace, { recursive: true, force: true });
}
