#!/usr/bin/env node
/**
 * Publishes the package after every release check has passed: `pnpm run release`.
 *
 * `--dry-run` runs the same checks and stops before publishing. The rules are in tools/release/release-checks.ts.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ReleaseRefusal, runRelease } from '../tools/release/release-checks.ts';

const packageRoot = path.resolve(import.meta.dirname, '..');
const { name, version } = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));

/** Runs one command in the package root. What it prints on stderr is always shown. */
function run([command, ...commandArguments], options) {
    const result = spawnSync(command, commandArguments, {
        cwd: packageRoot,
        encoding: 'utf8',
        stdio: ['inherit', options?.show === true ? 'inherit' : 'pipe', 'inherit'],
    });
    if (result.error !== undefined) process.stderr.write(`release: ${command} could not be started: ${result.error.message}\n`);
    return { status: result.status ?? 1, stdout: result.stdout ?? '' };
}

try {
    runRelease(process.argv.slice(2), {
        candidate: { name, version, changelog: readFileSync(path.join(packageRoot, 'CHANGELOG.md'), 'utf8') },
        run,
        report: (line) => process.stdout.write(`release: ${line}\n`),
    });
} catch (error) {
    if (!(error instanceof ReleaseRefusal)) throw error;
    process.stderr.write(`release refused: ${error.message}\n`);
    process.exitCode = 1;
}
