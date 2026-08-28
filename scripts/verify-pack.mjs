#!/usr/bin/env node
/**
 * Packs the CLI exactly as publishing would and proves the tarball is installable and runnable.
 *
 * This is a release-time check rather than a unit test: it shells out to `pnpm pack`, which runs the
 * full `prepack` and takes the pnpm store lock, so it stays separate from the test suite. Run it
 * before `pnpm run release`; the things it catches are npm manifest normalization, a published manifest pnpm cannot resolve,
 * and a `files` list that omits an artifact the
 * CLI needs at runtime. It installs the tarball in a separate consumer project instead of borrowing
 * this checkout's node_modules, so missing production dependencies cannot be masked.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
    // Pack with npm because npm publish normalizes the registry manifest differently from pnpm.
    const packedFilename = execFileSync('npm', ['pack', '--pack-destination', workspace], {
        cwd: packageRoot,
        encoding: 'utf8',
    })
        .trim()
        .split('\n')
        .at(-1);
    const tarball = path.resolve(workspace, String(packedFilename));
    execFileSync('tar', ['xzf', String(tarball)], { cwd: workspace });
    const packedPackageDirectory = path.join(workspace, 'package');
    const manifest = JSON.parse(readFileSync(path.join(packedPackageDirectory, 'package.json'), 'utf8'));
    check(manifest.bin?.modem === 'dist/modem.js', 'npm stripped or rewrote the modem executable from the packed manifest');

    // Concrete registry specifiers keep both npm and pnpm publish paths installable. Catch any
    // workspace-only dependency protocol before it reaches a release.
    const unresolved = Object.entries(manifest.dependencies ?? {}).filter(
        ([, specifier]) => specifier.startsWith('catalog:') || specifier.startsWith('workspace:'),
    );
    check(unresolved.length === 0, `published dependencies npm cannot install: ${unresolved.map(([name]) => name).join(', ')}`);

    // Use an empty consumer project and prefer pnpm's local store. This performs a real production-only
    // install without borrowing the source checkout; a network-disabled runner still fails plainly if
    // its store lacks a production dependency, rather than passing through a symlinked node_modules.
    const consumerDirectory = path.join(workspace, 'consumer');
    mkdirSync(consumerDirectory);
    writeFileSync(
        path.join(consumerDirectory, 'package.json'),
        `${JSON.stringify({ private: true, dependencies: { [manifest.name]: `file:${tarball}` } }, null, 2)}\n`,
    );
    try {
        execFileSync('corepack', ['pnpm', 'install', '--prod', '--ignore-scripts', '--prefer-offline'], {
            cwd: consumerDirectory,
            encoding: 'utf8',
            stdio: 'pipe',
        });
    } catch (error) {
        check(
            false,
            `clean production install of packed tarball failed (the consumer needs the pnpm store or registry):\n${error.stdout || error.stderr || error.message}`,
        );
    }
    const packageDirectory = path.join(consumerDirectory, 'node_modules', manifest.name);
    check(realpathSync(packageDirectory) !== realpathSync(packageRoot), 'consumer install resolved back to the source checkout');
    for (const [assetName, assetPath] of [
        ['CLI executable', 'dist/modem.js'],
        ['agent skill', 'skills/modem-cli/SKILL.md'],
    ]) {
        check(existsSync(path.join(packageDirectory, assetPath)), `packed tarball did not ship the required ${assetName}: ${assetPath}`);
    }
    // A packed CLI that cannot start is the failure this exists to find, so report it as one rather
    // than letting the spawn throw a stack trace over the actual diagnosis.
    const run = (arguments_) => {
        try {
            return execFileSync(path.join(consumerDirectory, 'node_modules', '.bin', 'modem'), arguments_, {
                cwd: consumerDirectory,
                encoding: 'utf8',
                // The packed CLI ships no spec; pin the checkout's committed spec so the check stays offline.
                env: { ...process.env, HOME: workspace, MODEM_CATALOG_FILE: path.join(packageRoot, 'openapi', 'openapi.json') },
                timeout: 60_000,
            });
        } catch (error) {
            check(false, `packed CLI failed to run \`modem ${arguments_.join(' ')}\`:\n${error.stderr || error.message}`);
        }
    };

    check(run(['--version']).trim() === manifest.version, 'packed executable did not report the package version');
    check(run(['auth', 'login', '--help']).includes('--no-open'), 'packed CLI did not expose the manual auth-login browser control');
    // A catalog-derived command: without a resolvable spec this exits CLI_CATALOG_UNAVAILABLE.
    check(run(['topics', 'list', '--help']).includes('--limit'), 'pinned OpenAPI spec did not produce resource commands');
    check(
        run(['skill', 'path']).trim() === path.join(realpathSync(packageDirectory), 'skills/modem-cli'),
        'packed tarball did not ship the bundled agent skill',
    );

    process.stdout.write(`verify-pack: ${manifest.name}@${manifest.version} packs, installs, and runs\n`);
} finally {
    rmSync(workspace, { recursive: true, force: true });
}
