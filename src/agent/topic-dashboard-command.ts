import { Command } from 'commander';
import { z } from 'zod';
import { MODEM_PRODUCTION_DASHBOARD_URL } from '../auth/cli-config.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { applyJsonFormatAlias, parseCliOutputFormat, type CliOutputFormat } from '../output/cli-output.ts';
import { writeBoundedCommandPayload } from '../output/command-output.ts';
import { addJqOutputOption } from '../output/jq-output.ts';

const organizationSlugSchema = z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9-]+$/u);
const topicIdSchema = z.uuid();
const topicResponseRecordSchema = z.record(z.string(), z.unknown());
const topicResponseValueSchema = z.unknown().pipe(topicResponseRecordSchema);
type TopicResponseRecord = z.output<typeof topicResponseRecordSchema>;
type TopicResponseValue = z.input<typeof topicResponseValueSchema>;

/** Options for topic dashboard URL generation. */
interface TopicDashboardCommandOptions {
    readonly org?: string;
    readonly format?: CliOutputFormat;
    readonly jq?: string;
}

/** Parsed dashboard location used to create topic links without an API request. */
interface ResolvedTopicDashboardLocation {
    readonly organizationSlug: string;
}

/** Registers topic dashboard URL printing without opening a browser. */
export function registerTopicDashboardCommands(topicsCommand: Command, dependencies: CliCommandDependencies): void {
    configureTopicDashboardCommand(topicsCommand.command('url').description('Print the Modem dashboard URL for a topic'))
        .argument('<topicId>', 'topicId path identifier')
        .action(async (topicId: string, options: TopicDashboardCommandOptions) => {
            const location = resolveTopicDashboardLocation(options, dependencies.io);
            const dashboardUrl = createTopicDashboardUrl(topicId, location);
            await writeTopicDashboardUrlResult(topicId, dashboardUrl, location.organizationSlug, options, dependencies.io);
        });
}

/** Resolves the organization slug and pins topic links to the production Modem dashboard. */
export function resolveTopicDashboardLocation(
    options: Pick<TopicDashboardCommandOptions, 'org'>,
    io: CliIo,
): ResolvedTopicDashboardLocation {
    const rawOrganizationSlug = options.org ?? io.env.MODEM_ORG_SLUG;
    const retryWithOrganizationSlug: CliNextStep = {
        action: 'show_topic_url_help',
        argv: ['modem', 'topics', 'url', '--help'],
    };
    if (rawOrganizationSlug === undefined || rawOrganizationSlug.trim() === '') {
        throw new CliExit('Organization slug is required; use --org or set MODEM_ORG_SLUG', 3, {
            code: 'CLI_ORG_SLUG_REQUIRED',
            nextSteps: [retryWithOrganizationSlug],
        });
    }
    const organizationSlugResult = organizationSlugSchema.safeParse(rawOrganizationSlug);
    if (!organizationSlugResult.success) {
        throw new CliExit('Organization slug must contain only letters, numbers, and hyphens', 3, {
            code: 'CLI_ORG_SLUG_INVALID',
            nextSteps: [retryWithOrganizationSlug],
        });
    }

    return { organizationSlug: organizationSlugResult.data };
}

/** Creates the canonical dashboard URL for one topic without calling the API. */
function createTopicDashboardUrl(topicId: string, location: ResolvedTopicDashboardLocation): URL {
    const topicIdResult = topicIdSchema.safeParse(topicId);
    if (!topicIdResult.success) {
        throw new CliExit('Topic ID must be a UUID', 3, {
            code: 'CLI_TOPIC_ID_INVALID',
        });
    }
    return new URL(
        `${encodeURIComponent(location.organizationSlug)}/topics/${encodeURIComponent(topicIdResult.data)}`,
        MODEM_PRODUCTION_DASHBOARD_URL,
    );
}

/** Adds a dashboard URL to a topic response object while preserving the API payload fields. */
export function addTopicDashboardUrl(
    sourceValue: TopicResponseValue,
    outputValue: TopicResponseValue,
    location: ResolvedTopicDashboardLocation,
    responsePath: string,
): TopicResponseRecord {
    const sourceResult = topicResponseValueSchema.safeParse(sourceValue);
    const outputResult = topicResponseValueSchema.safeParse(outputValue);
    const topicIdResult = topicIdSchema.safeParse(sourceResult.success ? sourceResult.data.id : undefined);
    if (!sourceResult.success || !outputResult.success || !topicIdResult.success) {
        throw new CliExit('Topic response cannot be enriched with a dashboard URL', 1, {
            code: 'CLI_TOPIC_URL_RESPONSE_INVALID',
            safeDetails: { path: responsePath },
        });
    }
    return {
        ...outputResult.data,
        dashboard_url: createTopicDashboardUrl(topicIdResult.data, location).toString(),
    };
}

/** Adds dashboard location options and structured output controls to topic URL commands. */
function configureTopicDashboardCommand(command: Command): Command {
    return addJqOutputOption(
        command
            .option('--org <slug>', 'organization slug, or MODEM_ORG_SLUG')
            .option('--format <format>', 'json or pretty', parseCliOutputFormat)
            .option('--json', 'emit a machine-readable result')
            .hook('preAction', (actionCommand) => {
                if (actionCommand.getOptionValue('format') === 'jsonl') {
                    throw new CliExit('Topic URL commands do not emit JSONL', 3, {
                        code: 'CLI_JSONL_REQUIRES_RECORDS',
                    });
                }
                applyJsonFormatAlias(actionCommand);
            }),
    );
}

/** Writes a standard topic dashboard URL result for both agents and interactive terminals. */
function writeTopicDashboardUrlResult(
    topicId: string,
    dashboardUrl: URL,
    organizationSlug: string,
    options: TopicDashboardCommandOptions,
    io: CliIo,
): Promise<void> {
    return writeBoundedCommandPayload(io, {
        payload: { topic_id: topicId, organization_slug: organizationSlug, dashboard_url: dashboardUrl.toString() },
        meta: { operation_id: 'topics.url' },
        format: options.format,
        jq: options.jq,
    });
}
