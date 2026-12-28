#!/usr/bin/env node
/**
 * Refreshes the committed `openapi/openapi.json`, the spec the CLI's generated commands are built from.
 *
 *   pnpm openapi:refresh            downloads the spec the production API serves
 *   pnpm openapi:refresh <file>     reads a spec already on disk instead
 *
 * The new spec is validated by building the CLI's command tree from it before anything is written, so a
 * spec the CLI cannot use leaves the committed one untouched. A usable spec is written with sorted keys and
 * the repository's formatting, so the diff shows only what the API changed. When it carries operations the
 * CLI cannot expose, it is still written, and the script names them and exits 1: the test suite fails until
 * each one has a command.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PUBLIC_SPEC_URL = 'https://api.modem.dev/v1/openapi.json';
const DOWNLOAD_TIMEOUT_MS = 30_000;
const packageRoot = path.resolve(import.meta.dirname, '..');
const committedSpecPath = path.join(packageRoot, 'openapi', 'openapi.json');

/** Reads the new spec from the file named on the command line, or downloads the public one. */
async function readNewSpec(sourceFile) {
    if (sourceFile !== undefined) return readFileSync(path.resolve(sourceFile), 'utf8');
    const response = await fetch(PUBLIC_SPEC_URL, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`${PUBLIC_SPEC_URL} answered ${response.status}`);
    return response.text();
}

/** Orders every object's keys, so the order the API happens to serialize them in never reaches the diff. */
function sortKeys(value) {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (!(value instanceof Object)) return value;
    return Object.fromEntries(
        Object.keys(value)
            .sort()
            .map((key) => [key, sortKeys(value[key])]),
    );
}

/** Builds the command tree from one spec file and returns the operations it leaves out; throws when the CLI rejects the spec. */
function listExcludedOperations(specPath, home) {
    const result = spawnSync(process.execPath, [path.join(packageRoot, 'bin', 'modem.js'), 'commands', 'list', '--json'], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: home, MODEM_TELEMETRY: '0', MODEM_CATALOG_FILE: specPath },
    });
    if (result.status !== 0) throw new Error(`the CLI cannot use this spec:\n${result.stdout || result.stderr}`);
    return JSON.parse(result.stdout).meta.excluded_operations ?? [];
}

const workspace = mkdtempSync(path.join(tmpdir(), 'modem-cli-refresh-openapi-'));
try {
    const stagedSpecPath = path.join(workspace, 'openapi.json');
    const spec = sortKeys(JSON.parse(await readNewSpec(process.argv[2])));
    writeFileSync(stagedSpecPath, `${JSON.stringify(spec, null, 4)}\n`);
    execFileSync(
        path.join(packageRoot, 'node_modules', '.bin', 'oxfmt'),
        ['-c', path.join(packageRoot, '.oxfmtrc.jsonc'), stagedSpecPath],
        {
            stdio: 'pipe',
        },
    );
    const excludedOperations = listExcludedOperations(stagedSpecPath, workspace);

    const changed = readFileSync(stagedSpecPath, 'utf8') !== readFileSync(committedSpecPath, 'utf8');
    if (changed) copyFileSync(stagedSpecPath, committedSpecPath);
    process.stdout.write(`refresh-openapi: openapi/openapi.json ${changed ? 'updated' : 'is already current'}\n`);
    if (excludedOperations.length > 0) {
        process.stderr.write(`refresh-openapi: ${excludedOperations.length} operation(s) have no command:\n`);
        for (const { method, path: route, operation_id: operationId, reason } of excludedOperations) {
            process.stderr.write(`  ${method} ${route} (${operationId ?? 'no operation id'}): ${reason}\n`);
        }
        process.exitCode = 1;
    }
} catch (error) {
    process.stderr.write(`refresh-openapi: openapi/openapi.json was not changed: ${error.message}\n`);
    process.exitCode = 1;
} finally {
    rmSync(workspace, { recursive: true, force: true });
}
