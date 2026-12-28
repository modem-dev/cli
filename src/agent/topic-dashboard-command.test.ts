import { type CliExit } from '../core/cli-errors.ts';
import { createAuthenticatedTestCliIo, createTestCliIo } from '../core/test-cli-io.ts';
import { createModemCliCommand } from '../program.ts';
import { createCliHarness } from '../testing/cli-harness.ts';

const TOPIC_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_TOPIC_ID = '22222222-2222-4222-8222-222222222222';

/** Creates the real CLI command tree around an explicit fetch seam. */
function createTopicDashboardTestCommand(io: ReturnType<typeof createTestCliIo>, options: { fetchImplementation?: typeof fetch } = {}) {
    return createModemCliCommand({
        io,
        fetchImplementation: options.fetchImplementation ?? (async () => new Response()),
    });
}

describe('topic dashboard commands', () => {
    it('prints the canonical production topic URL without authentication or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createTopicDashboardTestCommand(io, {
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await command.parseAsync(['node', 'modem', 'topics', 'url', TOPIC_ID, '--org', 'acme']);

        expect(io.stdout.join('')).toBe(
            `{"protocol_version":"1","ok":true,"data":{"topic_id":"${TOPIC_ID}","organization_slug":"acme","dashboard_url":"https://app.modem.dev/acme/topics/${TOPIC_ID}"},"meta":{"operation_id":"topics.url"}}\n`,
        );
        expect(io.stderr).toEqual([]);
        expect(fetchCalls).toBe(0);
    });

    it('uses MODEM_ORG_SLUG, and the production dashboard when no profile or MODEM_APP_URL names another', async () => {
        const io = createTestCliIo({
            env: {
                MODEM_ORG_SLUG: 'acme',
                MODEM_DASHBOARD_URL: 'https://preview.example.com',
            },
        });
        const command = createTopicDashboardTestCommand(io);

        await command.parseAsync(['node', 'modem', 'topics', 'url', TOPIC_ID, '--json']);

        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: true,
            data: {
                topic_id: TOPIC_ID,
                organization_slug: 'acme',
                dashboard_url: `https://app.modem.dev/acme/topics/${TOPIC_ID}`,
            },
            meta: { operation_id: 'topics.url' },
        });
        expect(JSON.parse(io.stdout.join(''))).not.toHaveProperty('next_steps');
        expect(io.stderr).toEqual([]);
    });

    it('renders the topic URL as text for an interactive stdout and keeps the envelope behind --format pretty', async () => {
        const io = createTestCliIo({ stdoutIsTTY: true });
        await createTopicDashboardTestCommand(io).parseAsync(['node', 'modem', 'topics', 'url', TOPIC_ID, '--org', 'acme']);

        expect(io.stdout.join('')).toBe(
            `topic_id: ${TOPIC_ID}\norganization_slug: acme\ndashboard_url: https://app.modem.dev/acme/topics/${TOPIC_ID}\n`,
        );
        expect(io.stderr).toEqual([]);

        const prettyIo = createTestCliIo({ stdoutIsTTY: true });
        await createTopicDashboardTestCommand(prettyIo).parseAsync([
            'node',
            'modem',
            'topics',
            'url',
            TOPIC_ID,
            '--org',
            'acme',
            '--format',
            'pretty',
        ]);
        expect(prettyIo.stdout.join('')).toBe(
            `${JSON.stringify(
                {
                    protocol_version: '1',
                    ok: true,
                    data: {
                        topic_id: TOPIC_ID,
                        organization_slug: 'acme',
                        dashboard_url: `https://app.modem.dev/acme/topics/${TOPIC_ID}`,
                    },
                    meta: { operation_id: 'topics.url' },
                },
                undefined,
                2,
            )}\n`,
        );
    });

    it.each([
        ['topic URL', ['topics', 'url', TOPIC_ID, '--json']],
        ['list URL enrichment', ['topics', 'list', '--include-url', '--format', 'json']],
    ])('requires an organization slug before %s can print or fetch', async (_surface, arguments_) => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createTopicDashboardTestCommand(io, {
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await expect(command.parseAsync(['node', 'modem', ...arguments_])).rejects.toMatchObject({
            code: 'CLI_ORG_SLUG_REQUIRED',
            exitCode: 3,
            nextStep: { action: 'show_help', argv: ['modem', 'topics', 'url', '--help'] },
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('rejects unsafe organization path segments before printing a URL', async () => {
        const io = createTestCliIo();
        const command = createTopicDashboardTestCommand(io);

        await expect(
            command.parseAsync(['node', 'modem', 'topics', 'url', TOPIC_ID, '--org', 'acme/../other', '--json']),
        ).rejects.toMatchObject({ code: 'CLI_ORG_SLUG_INVALID', exitCode: 3 } satisfies Partial<CliExit>);
    });

    it('adds production dashboard URLs before jq projects topic list rows', async () => {
        const transformed = `{"title":"Billing issue","dashboard_url":"https://app.modem.dev/acme/topics/${TOPIC_ID}"}\n`;
        const io = createAuthenticatedTestCliIo({
            env: { MODEM_ORG_SLUG: 'acme' },
            runCommand: () => ({ code: 0, stdout: transformed, stderr: '' }),
        });
        const command = createTopicDashboardTestCommand(io, {
            fetchImplementation: async () =>
                Response.json({
                    data: [{ id: TOPIC_ID, title: 'Billing issue' }],
                    totalCount: 1,
                    page: 1,
                    limit: 10,
                }),
        });

        await command.parseAsync(['node', 'modem', 'topics', 'list', '--include-url', '--jq', '.data[] | {title, dashboard_url}']);

        expect(io.stdout.join('')).toBe(transformed);
        expect(io.commands[0]?.stdin).toContain(`https://app.modem.dev/acme/topics/${TOPIC_ID}`);
        expect(io.stderr).toEqual([]);
    });

    it('adds production dashboard URLs while streaming every topic as JSONL', async () => {
        const io = createAuthenticatedTestCliIo({ env: { MODEM_ORG_SLUG: 'acme' } });
        let page = 0;
        const command = createTopicDashboardTestCommand(io, {
            fetchImplementation: async () => {
                page += 1;
                return Response.json({
                    data: [{ id: page === 1 ? TOPIC_ID : SECOND_TOPIC_ID, title: `Topic ${page}` }],
                    totalCount: 2,
                    page,
                    limit: 1,
                });
            },
        });

        await command.parseAsync(['node', 'modem', 'topics', 'list', '--include-url', '--limit', '1', '--format', 'jsonl']);

        expect(io.stdout.map((line) => JSON.parse(line))).toEqual([
            {
                id: TOPIC_ID,
                title: 'Topic 1',
                dashboard_url: `https://app.modem.dev/acme/topics/${TOPIC_ID}`,
            },
            {
                id: SECOND_TOPIC_ID,
                title: 'Topic 2',
                dashboard_url: `https://app.modem.dev/acme/topics/${SECOND_TOPIC_ID}`,
            },
        ]);
    });

    it('adds a production dashboard URL before jq projects a topic GET response', async () => {
        const transformed = `{"title":"Billing issue","dashboard_url":"https://app.modem.dev/acme/topics/${TOPIC_ID}"}\n`;
        const io = createAuthenticatedTestCliIo({
            runCommand: () => ({ code: 0, stdout: transformed, stderr: '' }),
        });
        const command = createTopicDashboardTestCommand(io, {
            fetchImplementation: async () => Response.json({ id: TOPIC_ID, title: 'Billing issue' }),
        });

        await command.parseAsync([
            'node',
            'modem',
            'topics',
            'get',
            TOPIC_ID,
            '--include-url',
            '--org',
            'acme',
            '--jq',
            '.data | {title, dashboard_url}',
        ]);

        expect(io.stdout.join('')).toBe(transformed);
        expect(io.commands[0]?.stdin).toContain(`https://app.modem.dev/acme/topics/${TOPIC_ID}`);
        expect(io.stderr).toEqual([]);
    });

    it('rejects JSONL for a single topic URL result', async () => {
        const io = createTestCliIo();
        const command = createTopicDashboardTestCommand(io);

        await expect(
            command.parseAsync(['node', 'modem', 'topics', 'url', TOPIC_ID, '--org', 'acme', '--format', 'jsonl']),
        ).rejects.toMatchObject({ code: 'CLI_JSONL_REQUIRES_RECORDS', exitCode: 3 } satisfies Partial<CliExit>);
    });
});

describe('topic links for the deployment and organization in use', () => {
    it('links to the organization the person signed in to once it is known, without a request', async () => {
        const harness = createCliHarness({ signedIn: false });
        harness.fake.autoApproveClaims = true;
        await harness.run('auth', 'login', '--email', 'ada@example.test', '--no-wait');
        await harness.run('auth', 'login', '--resume', '--code', 'BCDF-GHJK');
        const requestCount = harness.fake.requests.length;

        const signedIn = await harness.run('topics', 'url', TOPIC_ID);
        const overridden = await harness.run('topics', 'url', TOPIC_ID, '--org', 'other');

        expect(signedIn.data()).toMatchObject({ dashboard_url: `https://app.modem.dev/acme/topics/${TOPIC_ID}` });
        expect(overridden.data()).toMatchObject({ dashboard_url: `https://app.modem.dev/other/topics/${TOPIC_ID}` });
        expect(harness.fake.requests).toHaveLength(requestCount);
    });

    it.each([
        ['a sign-in that never recorded its organization', {}],
        ['an API key', { MODEM_API_KEY: 'modem_test_key' }],
    ])('requires --org for %s', async (_name, env) => {
        const result = await createCliHarness({ io: { env } }).run('topics', 'url', TOPIC_ID);

        expect(result.exitCode).toBe(3);
        expect(result.envelope().error?.code).toBe('CLI_ORG_SLUG_REQUIRED');
    });

    it("links to the active profile's dashboard", async () => {
        const harness = createCliHarness({ signedIn: false });
        const added = await harness.run(
            'profile',
            'add',
            'staging',
            '--app-url',
            'https://app.example.test',
            '--api-url',
            'https://api.example.test/v1',
            '--mcp-url',
            'https://mcp.example.test/mcp',
        );
        expect(added.exitCode).toBe(0);

        const result = await harness.run('topics', 'url', TOPIC_ID, '--org', 'acme', '--profile', 'staging');

        expect(result.data()).toMatchObject({ dashboard_url: `https://app.example.test/acme/topics/${TOPIC_ID}` });
    });
});
