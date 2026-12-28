import { InvalidArgumentError, type Command } from 'commander';
import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { detectAgentHost } from '../core/agent-environment.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createAppliedLocalStateOutputFailure } from '../core/cli-errors.ts';
import {
    inspectMcpHost,
    installMcpHost,
    listMcpHostScopes,
    mcpHosts,
    uninstallMcpHost,
    type McpHost,
    type McpHostReport,
    type McpInstallScope,
} from '../mcp/host-config.ts';
import type { McpClient, McpTool } from '../mcp/mcp-client.ts';
import { withModemMcp } from '../mcp/mcp-session.ts';
import {
    assertToolInputMatchesSchema,
    classifyToolEffect,
    createToolError,
    readToolInput,
    renderToolResult,
    requireTool,
    type ToolEffect,
} from '../mcp/tool-call.ts';
import type { CliProtocolObject } from '../output/cli-output.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { renderArgv, renderTextTable } from '../output/text-render.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';
import { recordOnboardingEvent } from '../telemetry/onboarding-telemetry.ts';

interface McpCallOptions extends CommandOutputOptions {
    readonly input?: string;
    readonly dryRun?: boolean;
    readonly yes?: boolean;
}

interface McpHostOptions extends CommandOutputOptions {
    readonly host: McpHost;
    readonly scope: McpInstallScope;
    readonly print?: boolean;
}

interface McpStatusOptions extends CommandOutputOptions {
    readonly host: McpHost;
    readonly scope?: McpInstallScope;
}

/** `mcp status` without `--scope`: one host at both scopes; null for a scope the host does not have (Codex project). */
interface McpHostScopesReport {
    readonly host: McpHost;
    readonly url: string;
    readonly installations: { readonly project: McpHostReport | null; readonly user: McpHostReport | null };
}

/** One tool as `mcp tools` lists it. */
type ToolSummary = { readonly name: string; readonly effect: ToolEffect; readonly description: string };

/** Registers MCP tool discovery, tool calls, and host registration. */
export function registerMcpCommands(program: Command, dependencies: CliCommandDependencies): void {
    const mcpCommand = program
        .command('mcp')
        .description("List and call the Modem MCP server's tools, or register the server with a coding agent");
    mcpCommand.action(() => mcpCommand.outputHelp());

    addCommandOutputOptions(
        mcpCommand.command('tools').description('List the tools the Modem MCP server offers you, as the server reports them'),
    ).action(async (options: CommandOutputOptions) => {
        await withModemMcp(dependencies, {}, async (client) => {
            const tools = await client.listTools();
            await writeCommandResult(
                dependencies.io,
                {
                    operationId: 'mcp.tools',
                    payload: { server: client.server, tools: tools.map(summarizeTool) },
                    renderText: (payload) =>
                        renderTextTable(payload.tools, [
                            { field: 'name', heading: 'tool' },
                            { field: 'effect', heading: 'effect' },
                            { field: 'description', heading: 'description' },
                        ]),
                },
                options,
            );
        });
    });

    addCommandOutputOptions(
        mcpCommand
            .command('describe')
            .description("Show one tool's description, annotations and input schema")
            .argument('<tool>', 'tool name, as `modem mcp tools` lists it'),
    ).action(async (toolName: string, options: CommandOutputOptions) => {
        await withModemMcp(dependencies, {}, async (client) => {
            const tool = requireTool(await client.listTools(), toolName);
            await writeCommandResult(
                dependencies.io,
                {
                    operationId: 'mcp.describe',
                    payload: { ...tool, effect: classifyToolEffect(tool), requires_confirmation: classifyToolEffect(tool) !== 'read' },
                    renderText: (payload) =>
                        [
                            `${payload.name} (${payload.effect})`,
                            payload.description ?? '',
                            '',
                            'Input schema:',
                            JSON.stringify(payload.inputSchema ?? {}, null, 2),
                        ].join('\n'),
                },
                options,
            );
        });
    });

    addCommandOutputOptions(
        mcpCommand
            .command('call')
            .description('Call one tool with a JSON object as its input')
            .argument('<tool>', 'tool name, as `modem mcp tools` lists it')
            .option('--input <json>', 'tool input: a JSON object, @file, or - for stdin (default: {})')
            .option('--dry-run', "validate the input against the tool's schema and report what would run; nothing is called")
            .option('--yes', 'confirm a tool that writes; read-only tools never need it')
            .addHelpText(
                'after',
                `
A tool the server marks read-only runs immediately. Any other tool changes Modem or spends
agent credits: it needs --yes, or a "y" at the prompt on a terminal (a coding agent is never
prompted). Without either the command exits 3 with code CLI_CONFIRMATION_REQUIRED: run the same
command again with --yes. next_steps holds that command only when there was no --input to repeat.
To ask the Modem agent a question, \`modem ask\` is the direct path.
`,
            ),
    ).action(async (toolName: string, options: McpCallOptions) => {
        await executeMcpCall(toolName, options, dependencies);
    });

    for (const action of ['install', 'uninstall'] as const) {
        const descriptions = {
            install: "Register the Modem MCP server in a coding agent's configuration (URL only; never a credential)",
            uninstall: 'Remove the registration `mcp install` wrote; any other entry is left alone',
        };
        addCommandOutputOptions(
            mcpCommand
                .command(action)
                .description(descriptions[action])
                .requiredOption('--host <host>', mcpHosts.join(', '), parseMcpHost)
                // Required, as for `skill install`: a default would write into whatever directory the command ran in.
                .requiredOption('--scope <scope>', 'project (this directory) or user (everywhere); Codex has user only', parseMcpScope)
                .option('--print', 'Claude Code user scope only: print the `claude mcp` command instead of running it')
                .addHelpText(
                    'after',
                    `
Claude Code keeps user-scoped servers in a file it rewrites while running, so for
--host claude --scope user this command reads Claude Code's configuration file but never writes it:
the change goes through Claude's own CLI (\`claude mcp add\`, \`claude mcp remove\`), every command run is
listed in ran_argv, and the file is read again to confirm it. When \`claude\` is not on PATH, or with
--print, nothing is run and the command is returned in manual_argv for you to run. Every other host
and scope is a file this command edits; there --print is refused.
`,
                ),
        ).action(async (options: McpHostOptions) => {
            const { io } = dependencies;
            const { mcpUrl } = resolveModemOrigins(io);
            const change = { install: installMcpHost, uninstall: uninstallMcpHost }[action];
            const report = await change(io, options.host, options.scope, mcpUrl, { print: options.print === true });
            if (action === 'install' && report.changed) {
                recordOnboardingEvent(dependencies, 'mcp_installed', { host: report.host, user_scope: report.scope === 'user' });
            }
            try {
                await writeCommandResult(io, { operationId: `mcp.${action}`, payload: report, renderText: renderHostReportText }, options);
            } catch (cause) {
                if (!report.changed) throw cause;
                throw createAppliedLocalStateOutputFailure(cause, { local_state_outcome: 'applied', path: report.path });
            }
        });
    }

    addCommandOutputOptions(
        mcpCommand
            .command('status')
            .description("Show whether the Modem MCP server is registered in a coding agent's configuration")
            .requiredOption('--host <host>', mcpHosts.join(', '), parseMcpHost)
            .option('--scope <scope>', 'project or user (default: report both, as `skill status` does)', parseMcpScope),
    ).action(async (options: McpStatusOptions) => {
        const { io } = dependencies;
        const { mcpUrl } = resolveModemOrigins(io);
        if (options.scope !== undefined) {
            const report = await inspectMcpHost(io, options.host, options.scope, mcpUrl);
            await writeCommandResult(io, { operationId: 'mcp.status', payload: report, renderText: renderHostReportText }, options);
            return;
        }
        const supported = listMcpHostScopes(options.host);
        const inspect = (scope: McpInstallScope) => (supported.includes(scope) ? inspectMcpHost(io, options.host, scope, mcpUrl) : null);
        const payload: McpHostScopesReport = {
            host: options.host,
            url: mcpUrl.toString(),
            installations: { project: await inspect('project'), user: await inspect('user') },
        };
        await writeCommandResult(io, { operationId: 'mcp.status', payload, renderText: renderHostScopesText }, options);
    });
}

/**
 * Calls one tool, gated by what the server says the tool does.
 *
 * Read-only tools run. Everything else needs `--yes` or an interactive "y"; `--dry-run` validates the input
 * against the tool's schema and returns without calling. The server's annotations are hints, so they decide
 * only how much confirmation this CLI asks for, never whether the server will allow the call.
 */
async function executeMcpCall(toolName: string, options: McpCallOptions, dependencies: CliCommandDependencies): Promise<void> {
    const { io } = dependencies;
    const input = await readToolInput(io, toolName, options.input);
    const onProgress = (text: string): void => io.writeStderr(`${renderTerminalSafeText(text)}\n`);
    await withModemMcp(dependencies, { onProgress }, (client) => callMcpTool(client, toolName, input, options, dependencies));
}

async function callMcpTool(
    client: McpClient,
    toolName: string,
    input: CliProtocolObject,
    options: McpCallOptions,
    dependencies: CliCommandDependencies,
): Promise<void> {
    const { io } = dependencies;
    const tool = requireTool(await client.listTools(), toolName);
    const effect = classifyToolEffect(tool);
    const validation = assertToolInputMatchesSchema(tool, input);

    if (options.dryRun === true) {
        await writeCommandResult(
            io,
            {
                operationId: 'mcp.call',
                payload: {
                    dry_run: true,
                    sent: false,
                    tool: tool.name,
                    effect,
                    requires_confirmation: effect !== 'read',
                    input,
                    validation,
                },
            },
            options,
        );
        return;
    }

    if (effect !== 'read' && options.yes !== true && !(await confirmAtTerminal(tool, effect, dependencies))) {
        // The input may hold a secret, and a command without it would confirm a different call, so the refusal
        // offers a command only when there was no input.
        const need = describeConfirmationNeed(tool, effect);
        throw new CliExit(`${need}. To confirm, run the same command again with --yes`, 3, {
            code: 'CLI_CONFIRMATION_REQUIRED',
            safeDetails: { tool: tool.name, effect },
            nextStep: options.input === undefined ? { action: 'confirm', argv: ['modem', 'mcp', 'call', tool.name, '--yes'] } : undefined,
        });
    }

    const result = await client.callTool(tool.name, input);
    if (result.isError) throw createToolError(tool.name, result);
    await writeCommandResult(
        io,
        {
            operationId: 'mcp.call',
            payload: { tool: tool.name, effect, structured_content: result.structuredContent ?? null, content: result.content },
            renderText: () => renderToolResult(result),
        },
        options,
    );
}

/** Asks a person at a terminal; anyone else (an agent, a pipe) must pass --yes, so nothing blocks on a prompt no one sees. */
async function confirmAtTerminal(tool: McpTool, effect: ToolEffect, dependencies: CliCommandDependencies): Promise<boolean> {
    const { io } = dependencies;
    if (!io.stdinIsTTY || !io.stderrIsTTY || detectAgentHost(io) !== undefined) return false;
    const answer = await io.promptLine(`${describeConfirmationNeed(tool, effect)}. Run it? [y/N] `);
    return answer !== undefined && /^y(?:es)?$/iu.test(answer.trim());
}

function describeConfirmationNeed(tool: McpTool, effect: ToolEffect): string {
    return effect === 'destructive'
        ? `${tool.name} can change or remove Modem data (or spend agent credits) and is not marked reversible`
        : `${tool.name} changes Modem data`;
}

function summarizeTool(tool: McpTool): ToolSummary {
    const description = (tool.description ?? tool.title ?? '').split('\n')[0] ?? '';
    return { name: tool.name, effect: classifyToolEffect(tool), description };
}

function renderHostReportText(report: McpHostReport): string {
    const lines: string[] = [];
    if (report.state === 'manual') lines.push(`Run this to finish: ${renderArgv(report.manual_argv ?? [])}`);
    else if (report.state === 'unconfirmed') {
        lines.push(`${report.host} (${report.scope}): not confirmed. Check with: ${renderArgv(report.manual_argv ?? [])}`);
    } else lines.push(`${report.host} (${report.scope}): ${report.state.replace('_', ' ')}${report.changed ? ' (updated)' : ''}`);
    if (report.path !== undefined) lines.push(`File: ${report.path}`);
    for (const argv of report.ran_argv ?? []) lines.push(`Ran: ${renderArgv(argv)}`);
    lines.push(`Server: ${report.url}`);
    if (report.note !== undefined) lines.push(report.note);
    return lines.join('\n');
}

function renderHostScopesText(payload: McpHostScopesReport): string {
    return (['project', 'user'] as const)
        .map((scope) => {
            const report = payload.installations[scope];
            return report === null ? `${payload.host} (${scope}): not supported` : renderHostReportText(report);
        })
        .join('\n\n');
}

function parseMcpHost(value: string): McpHost {
    const result = z.enum(mcpHosts).safeParse(value);
    if (result.success) return result.data;
    throw new InvalidArgumentError(`host must be one of ${mcpHosts.join(', ')}`);
}

function parseMcpScope(value: string): McpInstallScope {
    if (value === 'project' || value === 'user') return value;
    throw new InvalidArgumentError('scope must be project or user');
}
