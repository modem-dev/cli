#!/usr/bin/env node
/**
 * Packs the CLI and proves the tarball is complete, installable and runnable.
 *
 * This is a release-time check rather than a unit test: it runs `npm pack`, which runs the full `prepack`, and
 * then a pnpm install that takes the store lock, so it stays separate from the test suite. CI runs it, and so does
 * `pnpm run release`. It catches what npm's manifest normalization drops, a dependency specifier a consumer cannot
 * resolve, and a `files` list that omits something the CLI needs. It installs the tarball in a separate consumer
 * project instead of borrowing this checkout's node_modules, so missing production dependencies cannot be masked.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
    const shipped = execFileSync('tar', ['tzf', String(tarball)], { encoding: 'utf8' })
        .trim()
        .split('\n');
    // The license text is a condition of the MIT license, so a tarball without it must not be published.
    check(shipped.includes('package/LICENSE'), 'packed tarball does not contain LICENSE');
    const manifest = JSON.parse(readFileSync(path.join(packedPackageDirectory, 'package.json'), 'utf8'));
    check(manifest.bin?.modem === 'dist/modem.js', 'npm stripped or rewrote the modem executable from the packed manifest');
    check(manifest.license === 'MIT', 'the packed manifest does not declare the MIT license');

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
        ['agent setup guide', 'skills/modem-cli/references/agent-setup.md'],
        ['command contract reference', 'skills/modem-cli/references/command-contract.md'],
    ]) {
        check(existsSync(path.join(packageDirectory, assetPath)), `packed tarball did not ship the required ${assetName}: ${assetPath}`);
    }
    // Loaded into every CLI process below: opening any socket ends the process with a message, which
    // fails the check. So whatever passes here works from the package alone, with no network.
    const networkGuardPath = path.join(workspace, 'refuse-network.mjs');
    writeFileSync(
        networkGuardPath,
        `import net from 'node:net';
import { writeSync } from 'node:fs';
net.Socket.prototype.connect = () => {
    writeSync(2, 'the packed CLI opened a network connection\\n');
    process.exit(97);
};
`,
    );
    // A packed CLI that cannot start is the failure this exists to find, so report it as one rather
    // than letting the spawn throw a stack trace over the actual diagnosis.
    const run = (arguments_) => {
        try {
            return execFileSync(path.join(consumerDirectory, 'node_modules', '.bin', 'modem'), arguments_, {
                cwd: consumerDirectory,
                encoding: 'utf8',
                // The environment is a closed list so a developer's MODEM_API_KEY or agent markers cannot change the result.
                // Telemetry is off: this check runs setup commands and must never report to the real service.
                env: {
                    PATH: process.env.PATH,
                    HOME: workspace,
                    MODEM_TELEMETRY: '0',
                    NODE_OPTIONS: `--import=${pathToFileURL(networkGuardPath).href}`,
                },
                timeout: 60_000,
            });
        } catch (error) {
            check(false, `packed CLI failed to run \`modem ${arguments_.join(' ')}\`:\n${error.stderr || error.message}`);
        }
    };

    check(run(['--version']).trim() === manifest.version, 'packed executable did not report the package version');
    check(run(['auth', 'login', '--help']).includes('--no-open'), 'packed CLI did not expose the manual auth-login browser control');
    // Generated commands come from the spec inlined in the executable, and all of the committed spec's operations are there.
    check(run(['topics', 'list', '--help']).includes('--limit'), 'the bundled OpenAPI spec did not produce resource commands');
    const listing = JSON.parse(run(['commands', 'list', '--json']));
    check(listing.meta.catalog_source === 'bundled_openapi', 'packed CLI did not build its commands from the bundled OpenAPI spec');
    const packedCommandCount = listing.data.resources.reduce((count, { actions }) => count + Math.max(actions.length, 1), 0);
    const committedSpec = JSON.parse(readFileSync(path.join(packageRoot, 'openapi', 'openapi.json'), 'utf8'));
    const committedOperationCount = Object.values(committedSpec.paths).flatMap((pathItem) =>
        Object.values(pathItem).filter((operation) => operation.operationId !== undefined),
    ).length;
    check(
        packedCommandCount === committedOperationCount,
        `packed CLI exposes ${packedCommandCount} commands for the ${committedOperationCount} operations in openapi/openapi.json`,
    );
    check(
        run(['skill', 'path']).trim() === path.join(realpathSync(packageDirectory), 'skills/modem-cli'),
        'packed tarball did not ship the bundled agent skill',
    );

    // The onboarding surface: the agent guide prints with no sign-in, and status answers on a fresh machine without a network.
    const guide = run(['init']);
    check(guide.startsWith('# Set up Modem from a coding agent'), 'packed CLI did not print the agent setup guide for `modem init`');
    check(
        guide === readFileSync(path.join(packageDirectory, 'skills/modem-cli/references/agent-setup.md'), 'utf8'),
        'the guide `modem init` prints differs from the packed skills/modem-cli/references/agent-setup.md',
    );
    const status = JSON.parse(run(['status', '--json']));
    check(
        status.ok === true && status.data.ready === false && status.data.auth.state === 'signed_out',
        'packed `modem status` did not report a fresh machine as signed out',
    );
    check(status.data.cli_version === manifest.version, 'packed `modem status` did not report the package version');
    for (const [argv, expected] of [
        [['mcp', '--help'], 'install'],
        [['ask', '--help'], '--conversation'],
        [['org', '--help'], 'switch'],
        [['profile', '--help'], 'MODEM_PROFILE'],
        [['mcp', 'install', '--help'], '--print'],
        [['integrations', 'connect', '--help'], '--no-wait'],
    ]) {
        check(run(argv).includes(expected), `packed \`modem ${argv.join(' ')}\` did not mention ${expected}`);
    }

    // Test doubles and development-only dependencies must not reach the published executable.
    const executable = readFileSync(path.join(packageDirectory, 'dist/modem.js'), 'utf8');
    check(!executable.includes('FakeModem'), 'the packed executable contains the test fake');
    // The manifest is inlined for `--version`, so the name may appear as data; an import of it must not.
    check(
        !/(?:from|import\()\s*["']@modelcontextprotocol/u.test(executable),
        'the packed executable imports the development-only MCP server library',
    );
    const unexpected = shipped.filter(
        (entry) => !/^package\/(?:dist\/modem\.js|skills\/|package\.json$|README\.md$|LICENSE$|CHANGELOG\.md$)/u.test(entry),
    );
    check(unexpected.length === 0, `packed tarball ships unexpected files: ${unexpected.join(', ')}`);

    process.stdout.write(`verify-pack: ${manifest.name}@${manifest.version} packs, installs, and runs\n`);
} finally {
    rmSync(workspace, { recursive: true, force: true });
}
