import { z } from 'zod';
import { TEST_CLI_HOME } from '../core/test-cli-io.ts';
import { MODEM_CLI_SKILL_PATH, MODEM_CLI_VERSION } from '../package-assets.ts';
import { createCliHarness } from '../testing/cli-harness.ts';
import { SKILL_COPY_MARKER_FILE } from './skill-copy.ts';

describe('modem status', () => {
    it('still reports everything else when one coding agent’s directory cannot be inspected', async () => {
        const harness = createCliHarness({ signedIn: false });
        await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user');
        const { inspectPath } = harness.io;
        Object.assign(harness.io, {
            inspectPath: async (candidate: string) => {
                // What the real filesystem answers when `.cursor` is a regular file.
                if (candidate.startsWith('/workspace/.cursor/')) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
                return inspectPath(candidate);
            },
        });

        const result = await harness.run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({
            mcp: { hosts: [{ host: 'cursor', scope: 'user' }] },
            skill: [{ host: 'cursor', scope: 'project', state: 'conflict' }],
        });
    });

    it('reports a finished setup as ready with nothing mandatory left', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');
        harness.io.links.set(`${TEST_CLI_HOME}/.claude/skills/modem-cli`, MODEM_CLI_SKILL_PATH);
        await harness.run('mcp', 'install', '--host', 'cursor', '--scope', 'user');

        const result = await harness.run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toEqual({
            ready: true,
            cli_version: MODEM_CLI_VERSION,
            auth: { state: 'signed_in', person: { email: 'ada@example.test', name: 'Ada Example' } },
            organization: { state: 'selected', slug: 'acme', name: 'Acme' },
            integrations: { state: 'connected', connected: ['slack'], connectable: ['linear'] },
            mcp: {
                url: 'https://mcp.modem.dev/mcp',
                state: 'reachable',
                tool_count: 6,
                hosts: [{ host: 'cursor', scope: 'user', path: `${TEST_CLI_HOME}/.cursor/mcp.json` }],
            },
            skill: [{ host: 'claude', scope: 'user', path: `${TEST_CLI_HOME}/.claude/skills/modem-cli`, state: 'linked' }],
            next_steps: [],
        });
    });

    it('exits 0 when signed out and says to sign in first', async () => {
        const result = await createCliHarness({ signedIn: false }).run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({
            ready: false,
            auth: { state: 'signed_out', code: 'CLI_AUTH_REQUIRED' },
            organization: { state: 'unknown' },
            integrations: { state: 'unknown' },
            mcp: { state: 'unknown' },
            next_steps: [
                { step: 'sign_in', argv: ['modem', 'auth', 'login'] },
                { step: 'install_skill', argv: ['modem', 'skill', 'install', '--scope', 'user', '--host', 'agents'] },
            ],
        });
    });

    it('points at connecting an integration when none is connected', async () => {
        const result = await createCliHarness().run('status');

        expect(result.data()).toMatchObject({
            ready: false,
            integrations: { state: 'none_connected', connected: [], connectable: ['slack', 'linear'] },
            next_steps: expect.arrayContaining([
                { step: 'connect_integration', detail: expect.any(String), argv: ['modem', 'integrations', 'connect', 'slack'] },
            ]),
        });
    });

    it('points at signing in again once the person has left the organization they signed in to', async () => {
        const harness = createCliHarness();
        harness.fake.memberships = [{ id: 'org_2', workosOrganizationId: 'org_01GLOBEX', slug: 'globex', name: 'Globex', role: 'member' }];

        const result = await harness.run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({
            ready: false,
            // Modem refuses the agent's token once its person has left; the CLI cannot tell that from any other refusal.
            auth: { state: 'signed_out' },
            organization: { state: 'unknown' },
            next_steps: expect.arrayContaining([{ step: 'sign_in', detail: 'Sign in to Modem', argv: ['modem', 'auth', 'login'] }]),
        });
    });

    it('keeps reporting the rest when the MCP server is down', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');
        harness.fake.failNext('/mcp', () => Response.json({ error: 'Service Unavailable' }, { status: 503 }), 5);

        const result = await harness.run('status');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ ready: true, mcp: { state: 'unreachable', code: 'CLI_MCP_UNAVAILABLE' } });
    });

    it('reports an API key from the environment', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });

        expect((await harness.run('status')).data()).toMatchObject({
            auth: { state: 'api_key' },
            organization: { state: 'selected', slug: 'acme' },
        });
    });

    it('reports a current skill copy without a next step', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');

        const result = await harness.run('status');

        const path = `${TEST_CLI_HOME}/.claude/skills/modem-cli`;
        expect(result.data()).toMatchObject({
            skill: [{ host: 'claude', scope: 'user', path, state: 'copied', version: MODEM_CLI_VERSION }],
            next_steps: [],
        });
    });

    it('gives one command for every outdated copy in a scope', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.connectIntegration('slack');
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude,cursor');
        for (const [folder, version] of [
            ['.claude', '0.2.1'],
            ['.cursor', '0.3.0'],
        ]) {
            const markerPath = `${TEST_CLI_HOME}/${folder}/skills/modem-cli/${SKILL_COPY_MARKER_FILE}`;
            const marker = harness.io.files.get(markerPath) ?? '';
            harness.io.files.set(markerPath, marker.replace(`"version": "${MODEM_CLI_VERSION}"`, `"version": "${version}"`));
        }

        const json = await harness.run('status', '--json');
        const text = await harness.run('status');

        expect(json.data()).toMatchObject({
            next_steps: [
                {
                    step: 'update_skill',
                    detail: 'Update the Modem skill copies for claude, cursor (user), written by CLI 0.2.1, 0.3.0',
                    argv: ['modem', 'skill', 'install', '--scope', 'user', '--host', 'claude,cursor'],
                },
            ],
        });
        expect(text.stdout).toContain('    modem skill install --scope user --host claude,cursor\n');

        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude,cursor');
        expect((await harness.run('status', '--json')).data()).toMatchObject({ next_steps: [] });
    });

    it('reports a copy an older CLI wrote and says to install again, without rewriting it', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.connectIntegration('slack');
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');
        const markerPath = `${TEST_CLI_HOME}/.claude/skills/modem-cli/${SKILL_COPY_MARKER_FILE}`;
        const marker = harness.io.files.get(markerPath) ?? '';
        harness.io.files.set(markerPath, marker.replace(`"version": "${MODEM_CLI_VERSION}"`, '"version": "0.2.1"'));
        const filesBefore = new Map(harness.io.files);

        const json = await harness.run('status', '--json');
        const text = await harness.run('status');

        expect(json.data()).toMatchObject({
            skill: [{ host: 'claude', scope: 'user', state: 'outdated', version: '0.2.1' }],
            next_steps: [
                {
                    step: 'update_skill',
                    detail: 'Update the Modem skill copy for claude (user), written by CLI 0.2.1',
                    argv: ['modem', 'skill', 'install', '--scope', 'user', '--host', 'claude'],
                },
            ],
        });
        expect(text.stdout).toContain('✓ Skill installed for  claude (user, outdated)');
        expect(text.stdout).toContain(
            '  Update the Modem skill copy for claude (user), written by CLI 0.2.1\n    modem skill install --scope user --host claude',
        );
        expect(harness.io.files).toEqual(filesBefore);
    });

    it('renders the summary with each next command on its own line on a terminal', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });

        const result = await harness.run('status');

        expect(result.stdout).toBe(
            [
                'Modem setup is not finished.',
                '',
                '  ✓ Sign-in              signed in as ada@example.test',
                '  ✓ Organization         Acme (acme)',
                '  ○ Integrations         none connected yet',
                '  ✓ MCP server           reachable, 6 tools',
                '  ○ MCP registered in    no coding agent (optional)',
                '  ○ Skill installed for  no coding agent (optional)',
                '',
                'Next:',
                '  Connect a source of customer conversations',
                '    modem integrations connect slack',
                '  Optional: install the Modem skill so your coding agent knows these commands',
                '    modem skill install --scope user --host agents',
                '',
            ].join('\n'),
        );
    });
});

describe('modem status when part of Modem does not answer', () => {
    it('says it could not check, not that the person is signed out', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.failNext('/v1/whoami', () => Response.json({ message: 'down' }, { status: 503 }), 10);

        const json = await harness.run('status', '--json');
        const text = await harness.run('status');

        expect(json.exitCode).toBe(0);
        expect(json.data()).toMatchObject({
            ready: false,
            auth: { state: 'error', code: 'HTTP_503' },
            mcp: { state: 'unknown' },
            next_steps: expect.arrayContaining([{ step: 'check_again', detail: expect.any(String), argv: ['modem', 'status'] }]),
        });
        // Something wrong is marked apart from something not done yet.
        expect(text.stdout).toContain('! Sign-in              could not be checked (HTTP_503)');
        expect(text.stdout).toContain('○ Integrations         unknown');
        expect(text.stdout).toContain('○ MCP server           not checked');
        expect(harness.storedCredential()).toBeDefined();
    });

    it('does not say nothing is connected when the integrations could not be listed', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.failNext('/v1/integrations', () => Response.json({ message: 'down' }, { status: 503 }), 10);
        harness.fake.failNext('/mcp', () => Response.json({ error: 'down' }, { status: 503 }), 10);

        const json = await harness.run('status', '--json');
        const text = await harness.run('status');

        expect(json.data()).toMatchObject({
            ready: false,
            auth: { state: 'signed_in' },
            integrations: { state: 'unknown', code: 'HTTP_503' },
        });
        expect(JSON.stringify(json.data().next_steps)).not.toContain('connect_integration');
        expect(text.stdout).toContain('! MCP server           unreachable (CLI_MCP_UNAVAILABLE)');
    });

    it('works with an API key and no home directory: nothing it needs is stored', async () => {
        const harness = createCliHarness({ signedIn: false, io: { env: { HOME: undefined, MODEM_API_KEY: 'modem_fake_ci_key' } } });

        const result = await harness.run('status', '--json');

        expect(result.exitCode).toBe(0);
        expect(result.data()).toMatchObject({ auth: { state: 'api_key' } });
    });
});

describe('modem status for a profile', () => {
    it('names the profile and reads only its sign-in', async () => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        await harness.run('profile', 'add', 'staging');

        const json = await harness.run('--profile', 'staging', 'status', '--json');
        const text = await harness.run('--profile', 'staging', 'status');

        expect(json.data()).toMatchObject({
            profile: 'staging',
            auth: { state: 'signed_out' },
            next_steps: expect.arrayContaining([
                { step: 'sign_in', detail: 'Sign in to Modem', argv: ['modem', '--profile', 'staging', 'auth', 'login'] },
            ]),
        });
        expect(text.stdout).toContain('Profile: staging');
        expect(text.stdout).toContain('modem --profile staging auth login');
        expect((await harness.run('status', '--json')).data().profile).toBeUndefined();
    });
});

describe('modem status: what it tells the person to do', () => {
    const stepSchema = z.object({ step: z.string(), detail: z.string(), argv: z.array(z.string()) });
    const steps = async (harness: ReturnType<typeof createCliHarness>) =>
        z.array(stepSchema).parse((await harness.run('status', '--json')).data().next_steps);

    it.each(['modem_revoked_key', 'not-a-modem-key'])(
        'says to replace or unset a refused MODEM_API_KEY (%s), not to sign in',
        async (key) => {
            const harness = createCliHarness({ io: { stdoutIsTTY: true, env: { MODEM_API_KEY: key } } });

            const result = await steps(harness);
            const text = await harness.run('status');

            expect(result[0]).toEqual({
                step: 'replace_api_key',
                detail: expect.stringMatching(/unset or replace it/u),
                argv: ['modem', 'status'],
            });
            expect(JSON.stringify(result)).not.toContain('login');
            expect(text.stdout).toContain('! Sign-in              MODEM_API_KEY was not accepted');
        },
    );

    it('names no integration to connect when none can be', async () => {
        const harness = createCliHarness();
        harness.fake.integrations = harness.fake.integrations.filter((row) => row.state === 'locked');

        const result = await harness.run('status');

        expect(result.data()).toMatchObject({ ready: false, integrations: { state: 'none_connected', connectable: [] } });
        expect(JSON.stringify(result.data().next_steps)).not.toContain('connect');
    });

    it('says to check again when the integrations could not be read', async () => {
        const harness = createCliHarness();
        harness.fake.failNext('/v1/integrations', () => Response.json({ message: 'down' }, { status: 503 }), 10);

        expect((await steps(harness))[0]).toMatchObject({ step: 'check_again', argv: ['modem', 'status'] });
    });

    it.each([401, 403])('is not ready while the MCP server refuses the credential the API accepts with %i', async (status) => {
        const harness = createCliHarness({ io: { stdoutIsTTY: true } });
        harness.fake.connectIntegration('slack');
        harness.fake.failNext('/mcp', () => Response.json({ error: 'Unauthorized' }, { status }), 10);

        const json = await harness.run('status', '--json');
        const text = await harness.run('status');

        expect(json.data()).toMatchObject({
            ready: false,
            mcp: { state: 'refused', code: 'CLI_MCP_CREDENTIAL_REFUSED', message: expect.any(String) },
            next_steps: expect.arrayContaining([expect.objectContaining({ step: 'check_again', detail: expect.stringContaining('MCP') })]),
        });
        expect(text.stdout).toContain('Modem setup is not finished.');
        expect(text.stdout).toContain('! MCP server           refused this credential');
    });

    it('is not ready while the sign-in server refuses a token for the MCP server', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');
        harness.fake.onRequest = (request) => {
            const isForMcp = new URLSearchParams(request.body).get('resource')?.endsWith('/mcp') === true;
            if (request.path !== '/oauth2/token' || !isForMcp) return;
            harness.fake.failNext('/oauth2/token', () => Response.json({ error: 'invalid_target' }, { status: 400 }));
        };

        const result = await harness.run('status');

        expect(result.data()).toMatchObject({ ready: false, mcp: { state: 'refused', code: 'CLI_SIGN_IN_REFUSED' } });
    });

    it('says to replace an API key the MCP server refuses, never to sign in', async () => {
        const harness = createCliHarness({ io: { env: { MODEM_API_KEY: 'modem_fake_ci_key' } } });
        harness.fake.connectIntegration('slack');
        harness.fake.failNext('/mcp', () => Response.json({ error: 'Unauthorized' }, { status: 401 }), 10);

        const status = await harness.run('status');
        const question = await harness.run('ask', 'hello');

        expect(status.data()).toMatchObject({
            ready: false,
            auth: { state: 'api_key' },
            mcp: { state: 'refused', code: 'CLI_MCP_CREDENTIAL_REFUSED' },
            next_steps: expect.arrayContaining([expect.objectContaining({ step: 'replace_api_key', argv: ['modem', 'status'] })]),
        });
        expect(question.exitCode).toBe(3);
        expect(question.envelope().error).toMatchObject({
            code: 'CLI_MCP_CREDENTIAL_REFUSED',
            message: expect.stringContaining('replace it, or unset it to use a stored sign-in'),
        });
        expect(question.envelope()).not.toHaveProperty('next_steps');
        expect(status.stdout + question.stdout).not.toContain('login');
    });

    it('reports what stands in the way of the skill and how to clear it', async () => {
        const conflictPath = `${TEST_CLI_HOME}/.agents/skills/modem-cli`;
        const linkPath = `${TEST_CLI_HOME}/.cursor/skills/modem-cli`;
        const harness = createCliHarness({
            io: { stdoutIsTTY: true, files: { [`${conflictPath}/SKILL.md`]: 'mine', '/elsewhere/SKILL.md': 'other' } },
        });
        harness.fake.connectIntegration('slack');
        harness.io.links.set(linkPath, '/elsewhere');

        const json = await harness.run('status', '--json');
        const text = await harness.run('status');

        expect(json.data()).toMatchObject({
            skill: [
                { host: 'agents', scope: 'user', path: conflictPath, state: 'conflict' },
                { host: 'cursor', scope: 'user', path: linkPath, state: 'stale_link' },
            ],
            next_steps: [
                {
                    step: 'resolve_skill_conflict',
                    detail: expect.stringContaining(`${conflictPath} was not written by this CLI; move or delete it by hand`),
                    argv: ['modem', 'skill', 'install', '--scope', 'user', '--host', 'agents'],
                },
                { step: 'resolve_skill_conflict', detail: expect.stringContaining('is a link to something else') },
            ],
        });
        expect(text.stdout).toContain('○ Skill installed for   no coding agent (optional)');
        expect(text.stdout).toContain('! Skill not usable for  agents (user, conflict)');

        // Once a skill is installed somewhere, what is at another path is reported but asks for nothing.
        await harness.run('skill', 'install', '--scope', 'user', '--host', 'claude');
        expect(await steps(harness)).toEqual([]);
    });

    it('recommends the install that repairs a link that points at nothing', async () => {
        const harness = createCliHarness();
        harness.fake.connectIntegration('slack');
        harness.io.links.set(`${TEST_CLI_HOME}/.claude/skills/modem-cli`, '/gone/skills/modem-cli');

        const [step] = await steps(harness);
        const repaired = await harness.run(...(step?.argv.slice(1) ?? []));

        expect(step).toMatchObject({ step: 'install_skill', detail: expect.stringContaining('points at nothing') });
        expect(repaired.exitCode).toBe(0);
        expect(await steps(harness)).toEqual([]);
    });
});
