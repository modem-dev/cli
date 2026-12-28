import { type Command } from 'commander';
import { z } from 'zod';
import { resolveModemOrigins } from '../auth/cli-config.ts';
import { PersonCliSession, resolveCliSession } from '../auth/cli-session.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { applyJsonFormatAlias, parseCliOutputFormat, type CliOutputFormat } from '../output/cli-output.ts';
import { writeCommandPayload } from '../output/command-output.ts';
import { addJqOutputOption } from '../output/jq-output.ts';
import { FORMAT_OPTION_DESCRIPTION } from '../output/output-options.ts';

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

/** Help for `--org` on every command that builds topic links. */
export const TOPIC_ORGANIZATION_OPTION_DESCRIPTION = 'organization slug (default: MODEM_ORG_SLUG, then the one you signed in to)';

/** Options for topic dashboard URL generation. */
interface TopicDashboardCommandOptions {
    readonly org?: string;
    readonly format?: CliOutputFormat;
    readonly jq?: string;
}

/** Parsed dashboard location used to create topic links without an API request. */
export interface TopicDashboardLocation {
    readonly dashboardUrl: URL;
    readonly organizationSlug: string;
}

/** Registers topic dashboard URL printing without opening a browser. */
export function registerTopicDashboardCommands(topicsCommand: Command, dependencies: CliCommandDependencies): void {
    configureTopicDashboardCommand(topicsCommand.command('url').description('Print the Modem dashboard URL for a topic'))
        .argument('<topicId>', 'topicId path identifier')
        .action(async (topicId: string, options: TopicDashboardCommandOptions) => {
            const location = await resolveTopicDashboardLocation(options, dependencies);
            const dashboardUrl = createTopicDashboardUrl(topicId, location);
            await writeTopicDashboardUrlResult(topicId, dashboardUrl, location.organizationSlug, options, dependencies.io);
        });
}

/**
 * Resolves where topic links point: the active profile's dashboard, and the organization named by `--org`,
 * `MODEM_ORG_SLUG` or the stored sign-in, in that order. Makes no request.
 */
export async function resolveTopicDashboardLocation(
    options: Pick<TopicDashboardCommandOptions, 'org'>,
    dependencies: CliCommandDependencies,
): Promise<TopicDashboardLocation> {
    const { io } = dependencies;
    const environmentSlug = io.env.MODEM_ORG_SLUG?.trim() || undefined;
    const rawOrganizationSlug = options.org ?? environmentSlug ?? (await readSignedInOrganizationSlug(dependencies));
    const retryWithOrganizationSlug: CliNextStep = {
        action: 'show_help',
        argv: ['modem', 'topics', 'url', '--help'],
    };
    if (!rawOrganizationSlug?.trim()) {
        throw new CliExit('No organization slug is known for this sign-in; use --org or set MODEM_ORG_SLUG', 3, {
            code: 'CLI_ORG_SLUG_REQUIRED',
            nextStep: retryWithOrganizationSlug,
        });
    }
    const organizationSlugResult = organizationSlugSchema.safeParse(rawOrganizationSlug);
    if (!organizationSlugResult.success) {
        throw new CliExit('Organization slug must contain only letters, numbers, and hyphens', 3, {
            code: 'CLI_ORG_SLUG_INVALID',
            nextStep: retryWithOrganizationSlug,
        });
    }

    return { dashboardUrl: resolveModemOrigins(io).appUrl, organizationSlug: organizationSlugResult.data };
}

/** The organization the stored sign-in is for; undefined for an API key, no usable sign-in, or one that never recorded it. */
async function readSignedInOrganizationSlug(dependencies: CliCommandDependencies): Promise<string | undefined> {
    try {
        const session = await resolveCliSession(dependencies);
        return session instanceof PersonCliSession ? session.organizationSlug : undefined;
    } catch (cause) {
        // A link needs no usable sign-in, only the organization's name, which the caller can pass instead.
        if (cause instanceof CliExit) return undefined;
        throw cause;
    }
}

/** Creates the canonical dashboard URL for one topic without calling the API. */
function createTopicDashboardUrl(topicId: string, location: TopicDashboardLocation): URL {
    const topicIdResult = topicIdSchema.safeParse(topicId);
    if (!topicIdResult.success) {
        throw new CliExit('Topic ID must be a UUID', 3, {
            code: 'CLI_TOPIC_ID_INVALID',
        });
    }
    return new URL(
        `${encodeURIComponent(location.organizationSlug)}/topics/${encodeURIComponent(topicIdResult.data)}`,
        location.dashboardUrl,
    );
}

/** Adds a dashboard URL to a topic response object while preserving the API payload fields. */
export function addTopicDashboardUrl(
    sourceValue: TopicResponseValue,
    outputValue: TopicResponseValue,
    location: TopicDashboardLocation,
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
            .option('--org <slug>', TOPIC_ORGANIZATION_OPTION_DESCRIPTION)
            .option('--format <format>', FORMAT_OPTION_DESCRIPTION, parseCliOutputFormat)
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
    return writeCommandPayload(io, {
        payload: { topic_id: topicId, organization_slug: organizationSlug, dashboard_url: dashboardUrl.toString() },
        meta: { operation_id: 'topics.url' },
        format: options.format,
        jq: options.jq,
    });
}
