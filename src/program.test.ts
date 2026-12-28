import type { Command } from 'commander';
import { createTestCliIo } from './core/test-cli-io.ts';
import { createModemCliCommand } from './program.ts';
import { createCliHarness } from './testing/cli-harness.ts';

/** Every command that runs something, as its argv after `modem`; a group only prints its help. */
function listRunnableCommands(command: Command, path: readonly string[] = []): (readonly string[])[] {
    if (command.commands.length === 0) return [path];
    return command.commands.flatMap((child) => listRunnableCommands(child, [...path, child.name()]));
}

describe('the command tree', () => {
    // The agent guide tells an agent to pass --json to every command, so no command may refuse it.
    it('accepts --json and --format on every command', () => {
        const program = createModemCliCommand({ io: createTestCliIo(), fetchImplementation: async () => new Response() });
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
