import type { Command } from 'commander';
import type { AgentCatalogSpec } from './agent/agent-catalog-spec.ts';
import { createEditedCatalogSpec, createTestSpecOperation } from './agent/test-catalog.ts';
import { createTestCliIo } from './core/test-cli-io.ts';
import { createModemCliCommand } from './program.ts';
import { createCliHarness } from './testing/cli-harness.ts';

/** Every command that runs something, as its argv after `modem`; a group only prints its help. */
function listRunnableCommands(command: Command, path: readonly string[] = []): (readonly string[])[] {
    if (command.commands.length === 0) return [path];
    return command.commands.flatMap((child) => listRunnableCommands(child, [...path, child.name()]));
}

/** Builds the real command tree, from the bundled spec unless given another. */
function createTestProgram(catalogSpec?: AgentCatalogSpec): Command {
    return createModemCliCommand({ io: createTestCliIo(), fetchImplementation: async () => new Response(), catalogSpec });
}

/** Resources the CLI groups hand-written actions under, which a spec may add its own actions to. */
const SHARED_RESOURCE_NAMES = ['integrations', 'topics'];

/** Every root command the CLI registers whatever the spec holds: all but the one a single-operation spec adds. */
function listHandWrittenRootNames(): readonly string[] {
    const spec = createEditedCatalogSpec((document) => {
        document.paths = { '/widgets': { get: createTestSpecOperation('widgets.list', 'List widgets') } };
    });
    return createTestProgram(spec)
        .commands.map((command) => command.name())
        .filter((name) => name !== 'widgets');
}

describe('generated commands beside hand-written ones', () => {
    // Refreshing `openapi/openapi.json` fails here when the API gained an operation the CLI cannot expose.
    // Rename it in the command overlay, or teach the CLI its shape, before releasing.
    it('exposes every operation of the committed spec', async () => {
        const result = await createCliHarness({ signedIn: false }).run('commands', 'list');

        expect(result.exitCode).toBe(0);
        expect(result.envelope().meta?.excluded_operations ?? []).toEqual([]);
    });

    // What makes the test above fail for an operation the CLI would otherwise call wrongly or not mention.
    it.each([
        [
            'input a command cannot send',
            'input_unsupported',
            {
                '/widgets': {
                    post: {
                        ...createTestSpecOperation('widgets.upload', 'Upload'),
                        requestBody: { required: true, content: { 'multipart/form-data': {} } },
                    },
                },
            },
        ],
        ['an unknown method', 'method_unsupported', { '/widgets': { head: createTestSpecOperation('widgets.check', 'Check') } }],
        [
            'a three-part operation id',
            'operation_id_unsupported',
            { '/widgets': { post: createTestSpecOperation('widgets.comments.create', 'Comment') } },
        ],
    ])('lists an operation with %s as excluded', async (_name, reason, paths) => {
        const spec = createEditedCatalogSpec((document) => Object.assign(document.paths, paths));
        const harness = createCliHarness({
            io: { env: { MODEM_CATALOG_FILE: '/work/spec.json' }, files: { '/work/spec.json': spec.text } },
        });

        const listing = await harness.run('commands', 'list');

        expect(listing.envelope().meta?.excluded_operations).toEqual([expect.objectContaining({ reason })]);
    });

    it('excludes an operation that derives any hand-written root command name, and keeps every other command', async () => {
        const handWrittenNames = listHandWrittenRootNames();
        expect(handWrittenNames).toEqual(expect.arrayContaining(['api', 'ask', 'auth', 'init', 'mcp', 'org', 'profile', 'status']));
        // `help` is Commander's own. A shared resource takes more actions, so only its bare name is claimed.
        const planted = ['help', ...handWrittenNames].map((name) => ({
            path: `/${name}/planted`,
            operationId: SHARED_RESOURCE_NAMES.includes(name) ? name : `${name}.list`,
            command: SHARED_RESOURCE_NAMES.includes(name) ? name : `${name} list`,
        }));
        const spec = createEditedCatalogSpec((document) => {
            for (const { path, operationId } of planted) document.paths[path] = { get: createTestSpecOperation(operationId, 'Planted') };
        });
        const harness = createCliHarness({
            io: { env: { MODEM_CATALOG_FILE: '/work/spec.json' }, files: { '/work/spec.json': spec.text } },
        });

        const listing = await harness.run('commands', 'list');

        expect(listing.exitCode).toBe(0);
        expect(listing.envelope().meta?.excluded_operations).toEqual(
            planted.map(({ path, operationId, command }) => ({
                method: 'GET',
                path,
                operation_id: operationId,
                command,
                reason: 'built_in_command',
            })),
        );
        expect(listRunnableCommands(createTestProgram(spec))).toEqual(listRunnableCommands(createTestProgram()));
        expect((await harness.run('integrations', 'list')).exitCode).toBe(0);
        expect((await harness.run('auth', 'status')).exitCode).toBe(0);
    });
});

describe('the command tree', () => {
    // The agent guide tells an agent to pass --json to every command, so no command may refuse it.
    it('accepts --json and --format on every command', () => {
        const program = createTestProgram();
        const runnable = listRunnableCommands(program);
        const findCommand = (path: readonly string[]): Command =>
            path.reduce<Command>((parent, name) => parent.commands.find((child) => child.name() === name) ?? parent, program);

        const missing = runnable.filter((path) => {
            const flags = findCommand(path).options.map((option) => option.long);
            return !flags.includes('--json') || !flags.includes('--format');
        });

        expect(runnable.length).toBeGreaterThan(40);
        expect(missing).toEqual([]);
    });

    it.each([
        [['commands', 'list']],
        [['commands', 'list', 'topics']],
        [['describe', 'topics', 'list']],
        [['skill', 'status']],
        [['skill', 'path']],
        [['skill', 'install', '--scope', 'user', '--link']],
        [['skill', 'uninstall', '--scope', 'user']],
    ])('modem %j --json answers with one JSON envelope on a terminal', async (argv) => {
        const harness = createCliHarness({ signedIn: false, io: { stdoutIsTTY: true } });

        const result = await harness.run(...argv, '--json');

        expect(result.exitCode).toBe(0);
        expect(result.envelope()).toMatchObject({ ok: true });
    });

    it('prints the bare skill path without a machine format, for `cd "$(modem skill path)"`', async () => {
        const harness = createCliHarness({ signedIn: false });

        const bare = await harness.run('skill', 'path');
        const wrapped = await harness.run('skill', 'path', '--json');

        expect(bare.stdout.trim()).toMatch(/skills\/modem-cli$/u);
        expect(wrapped.data()).toEqual({ path: bare.stdout.trim() });
    });
});
