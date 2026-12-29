import { InvalidArgumentError, type Command } from 'commander';
import { z } from 'zod';
import { resolveCliSession } from '../auth/cli-session.ts';
import type { ArgvPinner } from '../auth/profile-argv.ts';
import { canAskPerson } from '../core/agent-environment.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, createMissingInput } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import {
    connectIntegration,
    DEFAULT_CONNECT_POLL_INTERVAL_SECONDS,
    DEFAULT_CONNECT_TIMEOUT_SECONDS,
    type IntegrationConnectOutcome,
} from '../integrations/integration-connect.ts';
import { integrationRowSchema, integrationSlugSchema, type IntegrationRow } from '../integrations/integration-list.ts';
import { createSetupScreen } from '../onboarding/setup-screen.ts';
import { connectIntegrationsStep } from '../onboarding/setup-steps.ts';
import { toCliProtocolValue } from '../output/cli-output.ts';
import { chooseMarks, type Marks } from '../output/marks.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { measureDisplayWidth, renderArgv, renderGenericText } from '../output/text-render.ts';
import { parseTimeoutSeconds } from './auth-command.ts';

interface IntegrationConnectOptions extends CommandOutputOptions {
    readonly open: boolean;
    readonly wait: boolean;
    readonly timeout: number;
    readonly interval: number;
}

/** Registers `integrations connect <slug>` beneath the integrations resource. */
export function registerIntegrationConnectCommand(integrationsCommand: Command, dependencies: CliCommandDependencies): void {
    addCommandOutputOptions(
        integrationsCommand
            .command('connect')
            .description('Open the dashboard page that connects an integration, then wait until the API reports it connected')
            .argument('[slug]', 'integration slug, as `modem integrations list` reports it; a person at a terminal may leave it out')
            .option('--no-open', 'print the connect URL instead of also opening a browser')
            .option('--no-wait', 'return the connect URL immediately instead of waiting for the connection')
            .option('--timeout <seconds>', 'how long to wait for the connection', parseTimeoutSeconds, DEFAULT_CONNECT_TIMEOUT_SECONDS)
            .option(
                '--interval <seconds>',
                'how often to re-read the integration list',
                parseIntervalSeconds,
                DEFAULT_CONNECT_POLL_INTERVAL_SECONDS,
            )
            .addHelpText(
                'after',
                `
The connection is made by a person in the browser. This command never trusts the browser:
it reports "connected" only when \`GET /v1/integrations\` says so. A wait that runs out exits 6
with the command that checks again. Only an organization admin can connect integrations.
On a terminal, with no slug, it lists the integrations you can connect and connects the ones you pick.
`,
            ),
    ).action(async (slug: string | undefined, options: IntegrationConnectOptions) => {
        if (slug === undefined) {
            if (!canAskPerson(dependencies.io, options.format))
                throw createMissingInput("missing required argument 'slug'", 'argument', ['modem', 'integrations', 'connect', '--help']);
            await connectIntegrationsStep(dependencies, createSetupScreen(dependencies.io));
            return;
        }
        const slugResult = integrationSlugSchema.safeParse(slug);
        if (!slugResult.success) {
            throw new CliExit('Integration slug must be lowercase letters, digits, and hyphens', 3, { code: 'CLI_ARGUMENT_INVALID' });
        }
        const session = await resolveCliSession(dependencies);
        const outcome = await connectIntegration(dependencies, session, {
            slug: slugResult.data,
            open: options.open,
            wait: options.wait,
            timeoutSeconds: options.timeout,
            intervalSeconds: options.interval,
        });
        if (outcome.timed_out === true) {
            throw new CliExit(`${outcome.display_name} is not connected yet; finish connecting it in the browser, then check again`, 6, {
                code: 'CLI_INTEGRATION_CONNECT_PENDING',
                retryable: true,
                safeDetails: { slug: outcome.slug, connect_url: outcome.connect_url, timeout_seconds: options.timeout },
                nextStep: { action: 'resume', argv: outcome.resume_argv ?? ['modem', 'integrations', 'list'] },
            });
        }
        await writeCommandResult(
            dependencies.io,
            { operationId: 'integrations.connect', payload: outcome, renderText: renderConnectOutcomeText },
            options,
        );
    });
}

function renderConnectOutcomeText(outcome: IntegrationConnectOutcome): string {
    if (outcome.status === 'connected') {
        const account = outcome.external_name === undefined ? '' : ` (${outcome.external_name})`;
        return `${outcome.display_name} is ${outcome.already_connected === true ? 'already ' : ''}connected${account}.`;
    }
    const lines = [`${outcome.display_name} is not connected yet.`, `Open: ${outcome.connect_url ?? ''}`];
    if (outcome.warning !== undefined) lines.push(`Note: ${outcome.warning}`);
    if (outcome.resume_argv !== undefined) lines.push(`Then check: ${renderArgv(outcome.resume_argv)}`);
    return lines.join('\n');
}

/**
 * Builds the text form of the rows `integrations list` returned, drawn with this platform's marks.
 *
 * The generated command owns the request; this only shapes its text. Rows this CLI cannot read fall back to
 * the generic renderer rather than printing nothing.
 */
export function createIntegrationListRenderer(io: CliIo): <Payload>(payload: Payload, pin?: ArgvPinner) => string {
    const marks = chooseMarks(io.platform);
    return (payload, pin = (argv) => argv) => {
        const value = toCliProtocolValue(payload);
        const candidates = z.array(z.unknown()).safeParse(value);
        if (!candidates.success) return renderGenericText(value);
        const rows = candidates.data.flatMap((candidate) => {
            const row = integrationRowSchema.safeParse(candidate);
            return row.success ? [row.data] : [];
        });
        if (rows.length !== candidates.data.length) return renderGenericText(value);
        return rows.length === 0 ? 'No integrations matched.' : renderIntegrationRows(rows, marks, pin);
    };
}

/** What a person does about a row, which is also the order the list is read in: what is wrong comes first. */
type IntegrationRowGroup = 'problem' | 'connected' | 'connectable' | 'dashboard' | 'locked';
const GROUP_ORDER: readonly IntegrationRowGroup[] = ['problem', 'connected', 'connectable', 'dashboard', 'locked'];

function groupIntegrationRow(row: IntegrationRow): IntegrationRowGroup {
    if (row.state === 'connected') return row.healthIssues.length > 0 ? 'problem' : 'connected';
    if (row.state === 'locked') return 'locked';
    return row.connectUrl === undefined ? 'dashboard' : 'connectable';
}

/**
 * One line per integration: its mark, name, slug, and the account or what stands in the way. The rows are
 * grouped by what to do about them and sorted by name inside a group, and the command that connects one is
 * said once, below, not on every row.
 */
function renderIntegrationRows(rows: readonly IntegrationRow[], marks: Marks, pin: ArgvPinner): string {
    const byName = new Intl.Collator('en', { sensitivity: 'base' });
    const sorted = rows
        .map((row) => ({ row, group: groupIntegrationRow(row) }))
        .sort(
            (left, right) =>
                GROUP_ORDER.indexOf(left.group) - GROUP_ORDER.indexOf(right.group) ||
                byName.compare(left.row.displayName, right.row.displayName),
        );
    const nameWidth = Math.max(...rows.map((row) => measureDisplayWidth(row.displayName)));
    const slugWidth = Math.max(...rows.map((row) => row.slug.length));
    const lines = sorted.map(({ row, group }) => {
        const mark = group === 'problem' ? marks.problem : group === 'connected' ? marks.done : marks.open;
        const name = row.displayName + ' '.repeat(nameWidth - measureDisplayWidth(row.displayName));
        return `  ${mark} ${name}  ${row.slug.padEnd(slugWidth)}  ${describeIntegrationRow(row)}`;
    });
    if (sorted.some(({ group }) => group === 'connectable')) {
        lines.push('', `Connect one: ${renderArgv(pin(['modem', 'integrations', 'connect']))} <slug>`);
    }
    return lines.join('\n');
}

function describeIntegrationRow(row: IntegrationRow): string {
    if (row.state === 'connected') {
        const health = row.healthIssues.map((issue) => issue.message).join('; ');
        return `${row.externalName ?? 'connected'}${health === '' ? '' : ` — ${health}`}`;
    }
    if (row.state === 'locked') return row.requiredPlan === undefined ? 'requires a higher plan' : `requires the ${row.requiredPlan} plan`;
    return row.connectUrl === undefined ? 'connect in the dashboard' : 'not connected';
}

function parseIntervalSeconds(value: string): number {
    const parsed = z.coerce.number().int().positive().max(300).safeParse(value);
    if (!parsed.success) throw new InvalidArgumentError('must be a whole number of seconds between 1 and 300');
    return parsed.data;
}
