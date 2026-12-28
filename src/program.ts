import { Command } from 'commander';
import { registerAgentCommands } from './agent/agent-commands.ts';
import { registerApiCommand } from './commands/api-command.ts';
import { registerAskCommand } from './commands/ask-command.ts';
import { registerAuthCommands } from './commands/auth-command.ts';
import { registerInitCommand } from './commands/init-command.ts';
import { registerMcpCommands } from './commands/mcp-command.ts';
import { registerOrgCommands } from './commands/org-command.ts';
import { registerProfileCommands } from './commands/profile-command.ts';
import { registerSkillCommand } from './commands/skill-command.ts';
import { registerStatusCommand } from './commands/status-command.ts';
import type { CliCommandDependencies } from './core/cli-dependencies.ts';
import { createCommanderOutput } from './output/cli-output.ts';
import { MODEM_CLI_VERSION } from './package-assets.ts';

/**
 * Top-level commands that never read the OpenAPI catalog. The entry point skips resolving the catalog for
 * them, so signing in, setup and MCP work without the API's spec being reachable.
 */
export const CATALOG_INDEPENDENT_COMMANDS: ReadonlySet<string> = new Set([
    'init',
    'status',
    'auth',
    'org',
    'profile',
    'ask',
    'mcp',
    'skill',
    'api',
]);

/** Builds the Modem command tree without parsing process arguments or catching failures. */
export function createModemCliCommand(dependencies: CliCommandDependencies): Command {
    const commanderOutput = createCommanderOutput(dependencies.io);
    const program = new Command()
        .name('modem')
        .description('Modem from the terminal: set up, ask the Modem agent, and query or update topics, companies and people')
        .version(MODEM_CLI_VERSION)
        .showHelpAfterError(dependencies.usageErrorFormat === undefined)
        .exitOverride()
        .configureOutput({
            ...commanderOutput,
            writeErr: () => undefined,
        })
        .addHelpText(
            'after',
            `
Start here:
  modem init                     set up (interactive on a terminal; prints the agent guide otherwise)
  modem status                   where setup stands and what to do next
  modem ask "<question>"         ask the Modem agent about your customers

Profiles: --profile <name> (or MODEM_PROFILE) runs any command against another deployment's own
          sign-in; see \`modem profile --help\`.

Telemetry: setup commands report setup progress (never input, output or names);
           MODEM_TELEMETRY=0 or DO_NOT_TRACK=1 turns it off.

Output: text on a terminal, one JSON envelope otherwise; --json or --format <text|json|pretty> to choose.
Exit codes: 0 ok, 1 failure, 2 sign-in needed, 3 usage or refused, 4 not found, 5 rate limited,
            6 still waiting on a person or a long run (next_steps has the command that resumes).

Machine-readable discovery (preferred for agents and scripts):
  modem commands list
  modem describe <resource> <action>
  modem mcp tools

Examples:
  modem auth login
  modem integrations list
  modem topics list --input '{"search":"billing","priorities":["high"]}'
  modem topics update <topicId> --input '{"priority":"high"}'
  modem api GET /topics --query limit=10
`,
        );
    program.action(() => program.outputHelp());

    registerInitCommand(program, dependencies);
    registerStatusCommand(program, dependencies);
    registerAuthCommands(program, dependencies);
    registerOrgCommands(program, dependencies);
    registerProfileCommands(program, dependencies);
    registerAskCommand(program, dependencies);
    registerMcpCommands(program, dependencies);
    registerSkillCommand(program, dependencies);
    registerAgentCommands(program, dependencies);
    registerApiCommand(program, dependencies);
    return program;
}
