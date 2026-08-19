import { createModemCliCommand } from '../commands/api-command.ts';
import { CliExit } from '../core/cli-errors.ts';
import { createAuthenticatedTestCliIo, createTestCliIo } from '../core/test-cli-io.ts';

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

    it('uses MODEM_ORG_SLUG but never allows environment configuration to replace the production dashboard host', async () => {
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

    it('pretty prints the standard topic URL envelope for an interactive stdout', async () => {
        const io = createTestCliIo({ stdoutIsTTY: true });
        const command = createTopicDashboardTestCommand(io);
        const envelope = {
            protocol_version: '1',
            ok: true,
            data: {
                topic_id: TOPIC_ID,
                organization_slug: 'acme',
                dashboard_url: `https://app.modem.dev/acme/topics/${TOPIC_ID}`,
            },
            meta: { operation_id: 'topics.url' },
        };

        await command.parseAsync(['node', 'modem', 'topics', 'url', TOPIC_ID, '--org', 'acme']);

        expect(io.stdout.join('')).toBe(`${JSON.stringify(envelope, undefined, 2)}\n`);
        expect(io.stderr).toEqual([]);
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
            nextSteps: [{ action: 'show_topic_url_help', argv: ['modem', 'topics', 'url', '--help'] }],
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

    it('adds production dashboard URLs to projected topic list rows', async () => {
        const io = createAuthenticatedTestCliIo({ env: { MODEM_ORG_SLUG: 'acme' } });
        const command = createTopicDashboardTestCommand(io, {
            fetchImplementation: async () =>
                Response.json({
                    data: [{ id: TOPIC_ID, title: 'Billing issue' }],
                    totalCount: 1,
                    page: 1,
                    limit: 10,
                }),
        });

        await command.parseAsync(['node', 'modem', 'topics', 'list', '--include-url', '--fields', 'title', '--format', 'json']);

        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: true,
            data: [
                {
                    title: 'Billing issue',
                    dashboard_url: `https://app.modem.dev/acme/topics/${TOPIC_ID}`,
                },
            ],
            meta: {
                operation_id: 'topics.list',
                status: 200,
                pagination: { total_count: 1, page: 1, limit: 10, pages_fetched: 1, complete: true },
            },
        });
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

        await command.parseAsync(['node', 'modem', 'topics', 'list', '--include-url', '--all', '--limit', '1', '--format', 'jsonl']);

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

    it('adds a production dashboard URL to a projected topic GET response', async () => {
        const io = createAuthenticatedTestCliIo();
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
            '--fields',
            'title',
            '--json',
        ]);

        expect(JSON.parse(io.stdout.join(''))).toEqual({
            protocol_version: '1',
            ok: true,
            data: {
                title: 'Billing issue',
                dashboard_url: `https://app.modem.dev/acme/topics/${TOPIC_ID}`,
            },
            meta: { operation_id: 'topics.get', status: 200 },
        });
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
