import { InvalidArgumentError, type Command } from 'commander';
import { z } from 'zod';
import { resolveCliSession } from '../auth/cli-session.ts';
import type { ArgvPinner } from '../auth/profile-argv.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit } from '../core/cli-errors.ts';
import {
    connectIntegration,
    DEFAULT_CONNECT_POLL_INTERVAL_SECONDS,
    DEFAULT_CONNECT_TIMEOUT_SECONDS,
    type IntegrationConnectOutcome,
} from '../integrations/integration-connect.ts';
import { integrationRowSchema, integrationSlugSchema, type IntegrationRow } from '../integrations/integration-list.ts';
import { toCliProtocolValue } from '../output/cli-output.ts';
import { addCommandOutputOptions, writeCommandResult, type CommandOutputOptions } from '../output/output-options.ts';
import { renderArgv, renderGenericText, renderTextTable } from '../output/text-render.ts';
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
            .argument('<slug>', 'integration slug, as `modem integrations list` reports it')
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
`,
            ),
    ).action(async (slug: string, options: IntegrationConnectOptions) => {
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
 * Renders the rows `integrations list` returned as a table for a terminal.
 *
 * The generated command owns the request; this only shapes its text. Rows this CLI cannot read fall back to
 * the generic renderer rather than printing nothing.
 */
export function renderIntegrationListPayload<Payload>(payload: Payload, pin: ArgvPinner = (argv) => argv): string {
    const value = toCliProtocolValue(payload);
    const candidates = z.array(z.unknown()).safeParse(value);
    if (!candidates.success) return renderGenericText(value);
    const rows = candidates.data.flatMap((candidate) => {
        const row = integrationRowSchema.safeParse(candidate);
        return row.success ? [row.data] : [];
    });
    if (rows.length !== candidates.data.length) return renderGenericText(value);
    return rows.length === 0 ? 'No integrations matched.' : renderIntegrationTable(rows, pin);
}

/** One aligned table of integrations: what it is, its state, and the account or the command that connects it. */
export function renderIntegrationTable(rows: readonly IntegrationRow[], pin: ArgvPinner = (argv) => argv): string {
    return renderTextTable(
        rows.map((row) => ({
            slug: row.slug,
            name: row.displayName,
            state: row.state,
            detail: describeIntegrationRow(row, pin),
        })),
        [
            { field: 'slug', heading: 'slug' },
            { field: 'name', heading: 'name' },
            { field: 'state', heading: 'state' },
            { field: 'detail', heading: 'detail' },
        ],
    );
}

function describeIntegrationRow(row: IntegrationRow, pin: ArgvPinner): string {
    if (row.state === 'connected') {
        const issues = row.healthIssues ?? [];
        const health = issues.length > 0 ? ` — ${issues.length} health issue${issues.length === 1 ? '' : 's'}` : '';
        return `${row.externalName ?? 'connected'}${health}`;
    }
    if (row.state === 'locked') return row.requiredPlan === undefined ? 'requires a higher plan' : `requires the ${row.requiredPlan} plan`;
    return row.connectUrl === undefined ? 'connect in the dashboard' : renderArgv(pin(['modem', 'integrations', 'connect', row.slug]));
}

function parseIntervalSeconds(value: string): number {
    const parsed = z.coerce.number().int().positive().max(300).safeParse(value);
    if (!parsed.success) throw new InvalidArgumentError('must be a whole number of seconds between 1 and 300');
    return parsed.data;
}
