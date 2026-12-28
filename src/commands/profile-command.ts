import type { Command } from 'commander';
import { getActiveProfile, PROFILE_FLAG, type ActiveProfile } from '../auth/profile-context.ts';
import {
    addProfile,
    listProfiles,
    parseProfileName,
    PROFILE_ENVIRONMENT_VARIABLE,
    removeProfile,
    showProfile,
    useProfile,
    type ProfileReport,
} from '../auth/profile-store.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { createAppliedLocalStateOutputFailure } from '../core/cli-errors.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { renderTextTable } from '../output/text-render.ts';

interface ProfileAddOptions extends CommandOutputOptions {
    readonly appUrl?: string;
    readonly apiUrl?: string;
    readonly mcpUrl?: string;
    readonly use?: boolean;
}

/** Registers the commands that list, create, select and remove named profiles. */
export function registerProfileCommands(program: Command, dependencies: CliCommandDependencies): void {
    const { io } = dependencies;
    const profileCommand = program
        .command('profile')
        .description('Keep separate sign-ins for separate Modem deployments (production, a preview, a local stack)')
        .addHelpText(
            'after',
            `
Each profile has its own endpoints, sign-in (and so its organization) and pending sign-in.
The active profile is, in order: ${PROFILE_FLAG} <name> on any command, ${PROFILE_ENVIRONMENT_VARIABLE},
the profile chosen with \`modem profile use\`, then "default" (production).
MODEM_APP_URL, MODEM_API_URL and MODEM_MCP_URL still override the active profile's endpoints.

  modem profile add local --app-url http://localhost:3000 --api-url http://localhost:8787/v1 --mcp-url http://localhost:8788/mcp
  modem --profile local auth login
  modem --profile local status
`,
        );
    profileCommand.action(() => profileCommand.outputHelp());

    addCommandOutputOptions(profileCommand.command('list').description('List every profile and mark the active one')).action(
        async (options: CommandOutputOptions) => {
            const active = getActiveProfile(io);
            const profiles = await listProfiles(io, active);
            await writeCommandResult(
                io,
                {
                    operationId: 'profile.list',
                    payload: { active: active.name, selected_by: active.selectedBy, profiles },
                    renderText: (payload) =>
                        renderTextTable(
                            payload.profiles.map((profile) => ({
                                name: profile.name,
                                active: profile.active ? 'active' : '',
                                signed_in: profile.signed_in ? 'yes' : 'no',
                                app: profile.app_url,
                                api: profile.api_url,
                            })),
                            [
                                { field: 'name', heading: 'profile' },
                                { field: 'active', heading: 'active' },
                                { field: 'signed_in', heading: 'signed in' },
                                { field: 'app', heading: 'dashboard' },
                                { field: 'api', heading: 'api' },
                            ],
                        ),
                },
                options,
            );
        },
    );

    addCommandOutputOptions(
        profileCommand
            .command('show')
            .description("Show one profile's endpoints and whether it holds a sign-in (default: the active profile)")
            .argument('[name]', 'profile name'),
    ).action(async (name: string | undefined, options: CommandOutputOptions) => {
        const active = getActiveProfile(io);
        const report = await showProfile(io, name === undefined ? active.name : parseProfileName(name), active);
        await writeProfileReport(dependencies, 'profile.show', withSelection(report, active), options);
    });

    addCommandOutputOptions(
        profileCommand
            .command('add')
            .description("Create a profile for another Modem deployment; an endpoint left out is production's")
            .argument('<name>', 'profile name: lowercase letters, digits, "-" or "_"')
            .option('--app-url <url>', 'dashboard origin (https, or http on localhost)')
            .option('--api-url <url>', 'API root, ending in /v1 (https, or http on localhost)')
            .option('--mcp-url <url>', 'MCP endpoint (https, or http on localhost)')
            .option('--use', 'also make it the active profile'),
    ).action(async (name: string, options: ProfileAddOptions) => {
        const profileName = parseProfileName(name);
        const added = await addProfile(
            io,
            profileName,
            { appUrl: options.appUrl, apiUrl: options.apiUrl, mcpUrl: options.mcpUrl },
            getActiveProfile(io),
        );
        const report = options.use === true ? await useProfile(io, profileName) : added;
        await writeAppliedProfileReport(dependencies, 'profile.add', report, options);
    });

    addCommandOutputOptions(
        profileCommand
            .command('use')
            .description(`Make a profile the active one for later commands (${PROFILE_FLAG} and ${PROFILE_ENVIRONMENT_VARIABLE} still win)`)
            .argument('<name>', 'profile name, or "default"'),
    ).action(async (name: string, options: CommandOutputOptions) => {
        const report = await useProfile(io, parseProfileName(name));
        await writeAppliedProfileReport(dependencies, 'profile.use', report, options);
    });

    addCommandOutputOptions(
        profileCommand
            .command('remove')
            .description('Delete a profile; one that is still signed in is refused until you sign out of it')
            .argument('<name>', 'profile name'),
    ).action(async (name: string, options: CommandOutputOptions) => {
        const profileName = parseProfileName(name);
        const { activeReset } = await removeProfile(io, profileName);
        try {
            await writeCommandResult(
                io,
                {
                    operationId: 'profile.remove',
                    payload: { name: profileName, removed: true, active_reset_to_default: activeReset },
                    renderText: (payload) =>
                        `Removed profile ${payload.name}.${payload.active_reset_to_default ? ' The active profile is now default.' : ''}`,
                },
                options,
            );
        } catch (cause) {
            throw createAppliedLocalStateOutputFailure(cause, { local_state_outcome: 'applied' });
        }
    });
}

/** A profile report plus how the active profile was chosen, which only `show` of the active profile can say. */
function withSelection(report: ProfileReport, active: ActiveProfile): ProfileReport & { readonly selected_by?: string } {
    return report.active ? { ...report, selected_by: active.selectedBy } : report;
}

async function writeProfileReport(
    dependencies: CliCommandDependencies,
    operationId: string,
    report: ProfileReport & { readonly selected_by?: string },
    options: CommandOutputOptions,
): Promise<void> {
    await writeCommandResult(dependencies.io, { operationId, payload: report, renderText: renderProfileText }, options);
}

/** Writes the report of a command that already changed local state, so an output failure still says it applied. */
async function writeAppliedProfileReport(
    dependencies: CliCommandDependencies,
    operationId: string,
    report: ProfileReport,
    options: CommandOutputOptions,
): Promise<void> {
    try {
        await writeProfileReport(dependencies, operationId, report, options);
    } catch (cause) {
        throw createAppliedLocalStateOutputFailure(cause, { local_state_outcome: 'applied' });
    }
}

function renderProfileText(report: ProfileReport & { readonly selected_by?: string }): string {
    const selection = report.selected_by === undefined ? '' : `, selected by ${report.selected_by}`;
    return [
        `Profile: ${report.name}${report.active ? ` (active${selection})` : ''}`,
        `Dashboard: ${report.app_url}`,
        `API: ${report.api_url}`,
        `MCP: ${report.mcp_url}`,
        `Signed in: ${report.signed_in ? 'yes' : 'no'}`,
    ].join('\n');
}
