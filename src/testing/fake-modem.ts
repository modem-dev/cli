import { z } from 'zod';
import type { CliFetch } from '../http/http-contracts.ts';
import { cliProtocolValueSchema, type CliProtocolObject, type CliProtocolValue } from '../output/cli-output.ts';

/**
 * An in-process stand-in for everything the CLI talks to: the dashboard's CLI endpoints (`/api/cli/*`),
 * WorkOS AuthKit's Agent Registration (discovery, `/agent/identity*`, `/oauth2/token`, `/oauth2/revoke`) as
 * the issuer's `auth.md` describes it, the `/v1` API, and the MCP server. It is one pure `(Request) => Response` function over controllable state, so the same fake serves
 * contract tests (as an injected `fetch`) and end-to-end tests (behind `node:http`; see
 * `fake-modem-http.ts`). Routing is by path only, so it answers for any origin.
 *
 * It implements the contract the CLI was built against, not the real servers. Where the real servers
 * differ, these tests cannot notice. One known difference: this MCP endpoint accepts an agent access
 * token, which the production MCP gateway does not.
 */

/** One organization the person belongs to: its Modem identity, its WorkOS id, and their role in it. */
export interface FakeMembership {
    readonly id: string;
    readonly workosOrganizationId: string;
    readonly slug: string;
    readonly name: string;
    readonly role: string;
}

/** One integration row; every field is as `GET /v1/integrations` returns it. */
export interface FakeIntegration {
    slug: string;
    displayName: string;
    state: 'connected' | 'not-connected' | 'available' | 'locked';
    requiredPlan?: string;
    healthIssues: { code: string; message: string; severity: 'error' | 'warning' }[];
    /** Null for a plan-locked integration and for one that produces no ingest messages. */
    events7d: number | null;
    externalName?: string;
    connectedAt?: string;
    settingsUrl: string;
    connectUrl?: string;
}

/** One request the fake received, with the facts tests assert on. Bodies are kept so tests can prove what was sent. */
export interface FakeRequestRecord {
    readonly method: string;
    readonly origin: string;
    readonly path: string;
    readonly search: string;
    readonly authorization: string | null;
    readonly idempotencyKey: string | null;
    readonly userAgent: string | null;
    readonly sessionId: string | null;
    readonly protocolVersion: string | null;
    readonly body: string;
}

/** A tool the fake MCP server offers. */
export interface FakeTool {
    readonly name: string;
    readonly description: string;
    readonly inputSchema?: CliProtocolObject;
    readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
}

/** One `service_auth` registration waiting to be claimed, and the attempts (links) minted for it. */
export interface FakeClaim {
    readonly claimToken: string;
    readonly email: string;
    readonly expiresAt: number;
    status: 'unclaimed' | 'approved' | 'denied' | 'claimed';
    /** The WorkOS organization picked on the claim page; null approves without one. */
    organization: string | null;
    /** Each attempt's link token and the code its page shows once approved; the last is current. */
    readonly attempts: { readonly token: string; readonly userCode: string; readonly expiresAt: number }[];
}

/** One live agent registration: what its tokens are for. */
interface FakeSession {
    readonly id: string;
    readonly workosOrganizationId: string | null;
}

/** The body of `POST /api/cli/events`. Strict, so a field the contract does not name fails the request. */
const telemetryEventSchema = z.strictObject({
    run_id: z.string().min(1),
    event: z.string().min(1),
    cli_version: z.string().min(1),
    os: z.string().min(1),
    agent_host: z.string().optional(),
    // As the server reads them: `host` is one of the agents it knows, and an event naming another is refused here
    // so a test notices (the server drops it silently).
    properties: z
        .object({ host: z.enum(['claude', 'cursor', 'codex', 'gemini']).optional(), code: z.string().optional() })
        .catchall(z.union([z.string(), z.number(), z.boolean()]))
        .optional(),
});

/** One onboarding event as the fake received it. */
export type FakeTelemetryEvent = z.infer<typeof telemetryEventSchema> & { readonly authorization: string | null };

/** Parses a request body as JSON for schema validation; anything unparsable validates as nothing. */
function parseJsonBody(body: string): ReturnType<typeof JSON.parse> {
    try {
        return JSON.parse(body);
    } catch {
        return undefined;
    }
}

interface AgentRun {
    readonly conversationId: string;
    readonly runId: string;
    readonly prompt: string;
    status: 'working' | 'completed' | 'failed' | 'cancelled';
    polls: number;
}

/** A one-shot (or n-shot) canned response for requests whose path starts with `pathPrefix`; one that throws drops the connection. */
interface Fault {
    readonly pathPrefix: string;
    readonly method?: string;
    remaining: number;
    readonly respond: () => Response | Promise<Response>;
}

/** One topic as `GET /v1/topics` returns it. */
const FAKE_TOPIC = {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'SSO login loop',
    summary: 'Customers are sent back to the login page after SSO.',
    priority: 'high',
    issueType: 'bug_report',
    lifecycleState: 'open',
    lifecycleStateConfidence: 0.9,
    linkedTicket: null,
    keywords: ['sso'],
    sources: ['slack'],
    authors: [],
    persons: [],
    eventCount: 3,
    messageCount: 3,
    staffResponseGroupCount: 0,
    totalGroupCount: 1,
};

const FAKE_API_KEY = 'modem_fake_ci_key';
/** Agent access tokens live five minutes. */
const ACCESS_TOKEN_LIFETIME_SECONDS = 300;
/** A claim attempt (one link and its code) lives five minutes. */
const CLAIM_ATTEMPT_LIFETIME_SECONDS = 300;
const SUPPORTED_MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const rpcRequestSchema = z.object({
    jsonrpc: z.literal('2.0'),
    id: z.union([z.string(), z.number()]).optional(),
    method: z.string().optional(),
    params: z.record(z.string(), cliProtocolValueSchema).optional(),
});
const toolCallParamsSchema = z.object({ name: z.string(), arguments: z.record(z.string(), cliProtocolValueSchema).optional() });
const agentStartSchema = z.object({
    prompt: z.string().min(1),
    idempotency_key: z.string().min(1),
    conversation_id: z.string().optional(),
});
const agentRunRefSchema = z.object({ conversation_id: z.string(), run_id: z.string(), wait_seconds: z.number().min(0).max(25).optional() });

const DEFAULT_TOOLS: readonly FakeTool[] = [
    {
        name: 'modem_agent_invoke',
        description: 'Ask the Modem agent a question.\nSpends agent credits.',
        inputSchema: {
            type: 'object',
            properties: { prompt: { type: 'string', minLength: 1 }, idempotency_key: { type: 'string', minLength: 1 } },
            required: ['prompt', 'idempotency_key'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
    },
    {
        name: 'modem_agent_get_run',
        description: 'Read an agent run, waiting up to wait_seconds for it to finish.',
        inputSchema: {
            type: 'object',
            properties: {
                conversation_id: { type: 'string' },
                run_id: { type: 'string' },
                wait_seconds: { type: 'number', minimum: 0, maximum: 25 },
            },
            required: ['conversation_id', 'run_id'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: 'modem_agent_send_message',
        description: 'Continue an agent conversation.',
        inputSchema: {
            type: 'object',
            properties: { conversation_id: { type: 'string' }, prompt: { type: 'string' }, idempotency_key: { type: 'string' } },
            required: ['conversation_id', 'prompt', 'idempotency_key'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
    },
    {
        name: 'modem_agent_cancel_run',
        description: 'Cancel an agent run.',
        inputSchema: {
            type: 'object',
            properties: { conversation_id: { type: 'string' }, run_id: { type: 'string' } },
            required: ['conversation_id', 'run_id'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
    },
    {
        name: 'modem_docs',
        description: 'Search the Modem documentation.',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
        annotations: { readOnlyHint: true },
    },
    {
        name: 'update_topic',
        description: 'Change a topic.',
        inputSchema: {
            type: 'object',
            properties: { topicId: { type: 'string', format: 'uuid' }, priority: { type: 'string', enum: ['low', 'medium', 'high'] } },
            required: ['topicId'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
    },
];

/** Modem's automation tools, as the server lists them for a person with `data:read` and `agent:invoke`. Off by default. */
export const FAKE_AUTOMATION_TOOLS: readonly FakeTool[] = [
    {
        name: 'list_automations',
        description: 'List every automation in the organization.',
        inputSchema: { type: 'object', properties: { userId: { type: 'string' } }, additionalProperties: false },
        annotations: { readOnlyHint: true },
    },
    {
        name: 'create_automation',
        description: 'Create an automation.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', minLength: 1 },
                timezone: { type: 'string', minLength: 1 },
                schedule: { type: 'object' },
                prompt: { type: 'string', minLength: 1 },
                modelLevel: { type: 'string', enum: ['low', 'med', 'high'] },
                outputChannels: { anyOf: [{ type: 'array', items: { type: 'object' } }, { type: 'null' }] },
                sourceDefaultTaskSlug: { type: 'string' },
            },
            required: ['name', 'timezone', 'schedule'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
    },
];

/** The template `GET /v1/automation-templates/{slug}` serves, shaped as Modem's template detail. */
const FAKE_AUTOMATION_TEMPLATE = {
    slug: 'weekly-customer-digest',
    name: 'Weekly customer digest',
    subtitle: 'What customers asked about this week.',
    requiredIntegrations: ['slack'],
    description: 'Summarizes the week in customer conversations.',
    prompt: '1. Read the topics customers raised this week.\n2. Post a short digest.',
    schedule: { type: 'cron', expr: '0 9 * * 1' },
    modelLevel: 'med',
    outputChannels: [{ channel: 'slack', mode: 'any', destinations: null }],
    relatedTemplates: [],
};

/** The fake's whole world. Tests reach in and change it; every field is plain data. */
export class FakeModem {
    /** Time source; contract tests share the CLI's test clock so token expiry and device expiry line up. */
    now: () => number = () => Date.now();
    readonly requests: FakeRequestRecord[] = [];
    /** Every onboarding event accepted at `POST /api/cli/events`, with the credentials it arrived with. */
    readonly telemetryEvents: FakeTelemetryEvent[] = [];
    /** Accept the events request and never answer it, as a stalled server would. */
    telemetryHangs = false;
    /** Called for every request after it is recorded; tests use it to act at an exact point in a flow. */
    onRequest: ((request: FakeRequestRecord) => void) | undefined;
    readonly person = { id: 'user_1', email: 'ada@example.test', name: 'Ada Example' };
    memberships: FakeMembership[] = [{ id: 'org_1', workosOrganizationId: 'org_01ACME', slug: 'acme', name: 'Acme', role: 'admin' }];
    /** The AuthKit issuer the protected-resource metadata names; undefined names the origin it was asked at. */
    authkitIssuer: string | undefined;
    /** Answer discovery with no `agent_auth` block, as an issuer without Agent Registration does. */
    agentAuthUnavailable = false;
    /** Refuse `service_auth` registrations, as an environment with the method switched off does. */
    serviceAuthDisabled = false;
    /** Registrations left before `rate_limit_exceeded` (the real limit is five an hour per IP). */
    registrationsRemaining = 5;
    /** Attempts one claim may mint before `too_many_attempts`, the first included. */
    maxAttemptsPerClaim = 5;
    /** How long an assertion lives before the token endpoint refuses it and a refresh is needed. */
    assertionLifetimeSeconds = 3600;
    /** Answer every token exchange for this WorkOS organization, whatever the registration is for. */
    tokenAnswersOrganization: string | undefined;
    /** Where the claim page links point: Modem's dashboard, configured as the environment's claim flow page. */
    claimPageOrigin = 'https://app.modem.dev';
    /** Approve each new claim by itself, for the first membership, so a subprocess test can finish with {@link currentUserCode}. */
    autoApproveClaims = false;
    integrations: FakeIntegration[] = [
        createIntegration('slack', 'Slack'),
        createIntegration('linear', 'Linear'),
        {
            ...createIntegration('salesforce', 'Salesforce'),
            state: 'locked',
            requiredPlan: 'enterprise',
            events7d: null,
            connectUrl: undefined,
        },
    ];
    tools: FakeTool[] = [...DEFAULT_TOOLS];

    /** Mark an integration connected once `GET /v1/integrations` has been read this many more times. */
    connectAfterListReads: { slug: string; reads: number } | undefined;
    /** How many `modem_agent_get_run` calls a run answers `working` before it completes. */
    agentPollsUntilComplete = 1;
    agentAnswer = 'Three customers asked about SSO this week.';
    agentOutcome: 'completed' | 'failed' = 'completed';

    /** MCP transport behaviour. */
    mcpResponseMode: 'json' | 'sse' = 'json';
    mcpUseSessions = false;
    mcpToolPageSize: number | undefined;
    /** Emitted as `notifications/progress` before a tool result when responding over SSE. */
    mcpProgressMessages: string[] = [];
    /** The protocol version `initialize` answers with; undefined echoes a supported request or falls back. */
    mcpProtocolVersion: string | undefined;

    /** Registrations revoked at `POST /oauth2/revoke`, by id. */
    readonly revokedSessions: string[] = [];
    readonly claims: FakeClaim[] = [];
    readonly agentRuns: AgentRun[] = [];
    /** Automations `create_automation` made, in order; `list_automations` returns them. */
    readonly automations: CliProtocolObject[] = [];
    readonly #accessTokens = new Map<string, { readonly expiresAt: number; readonly audience: string; readonly session: FakeSession }>();
    readonly #assertions = new Map<string, { readonly expiresAt: number; readonly session: FakeSession }>();
    readonly #refreshTokens = new Map<string, FakeSession>();
    readonly #mcpSessions = new Set<string>();
    readonly #faults: Fault[] = [];
    #counter = 0;
    #attemptsIssued = 0;
    #integrationListReads = 0;

    /** The fake as a `fetch` implementation. */
    readonly fetch: CliFetch = (input, init) => this.handle(new Request(input, init));

    /** An org API key the fake accepts, bound to the first membership. */
    get apiKey(): string {
        return FAKE_API_KEY;
    }

    /** The WorkOS organization id of the membership with `slug`; a test naming one that does not exist is a test bug. */
    workosOrganizationIdOf(slug: string): string {
        const membership = this.memberships.find((candidate) => candidate.slug === slug);
        if (membership === undefined) throw new Error(`No fake membership ${slug}`);
        return membership.workosOrganizationId;
    }

    /** Issues an agent identity as if a claim had completed for an organization (by default the first), for tests that start signed in. */
    issueIdentity(workosOrganizationId: string | null = this.memberships[0]?.workosOrganizationId ?? null) {
        this.#counter += 1;
        return this.#issueIdentityFor({ id: `agent_reg_${this.#counter}`, workosOrganizationId });
    }

    /** Invalidates every access token, as a server-side revocation or key rotation would. */
    expireAccessTokens(): void {
        this.#accessTokens.clear();
    }

    /** Invalidates every assertion, so the next exchange answers `invalid_grant` and the CLI must refresh. */
    expireAssertions(): void {
        this.#assertions.clear();
    }

    /** Revokes every registration: exchanges answer `invalid_grant` and refreshes `invalid_refresh_token`. */
    revokeAllSessions(): void {
        this.#accessTokens.clear();
        this.#assertions.clear();
        this.#refreshTokens.clear();
    }

    #issueIdentityFor(session: FakeSession) {
        this.#counter += 1;
        const expiresAt = this.now() + this.assertionLifetimeSeconds * 1000;
        const assertion = `${base64UrlJson({ alg: 'RS256' })}.${base64UrlJson({ sub: session.id, exp: Math.floor(expiresAt / 1000) })}.fake_assertion_${this.#counter}`;
        const refreshToken = `rt_${this.#counter}_fake_refresh_token`;
        this.#assertions.set(assertion, { expiresAt, session });
        this.#refreshTokens.set(refreshToken, session);
        return { assertion, refreshToken };
    }

    #issueAccessToken(session: FakeSession, audience: string) {
        this.#counter += 1;
        const expiresAt = this.now() + ACCESS_TOKEN_LIFETIME_SECONDS * 1000;
        const workosOrganizationId = this.tokenAnswersOrganization ?? session.workosOrganizationId;
        const claims = {
            sub: session.id,
            aud: audience,
            act: { sub: 'user_01FAKE' },
            scope: 'data:read data:write agent:invoke',
            exp: Math.floor(expiresAt / 1000),
            jti: `token_${this.#counter}`,
        };
        const payload = workosOrganizationId === null ? claims : { ...claims, org_id: workosOrganizationId };
        const accessToken = `${base64UrlJson({ alg: 'RS256' })}.${base64UrlJson(payload)}.fake_signature_${this.#counter}`;
        // The CLI schedules re-mints from `exp`, which has whole-second precision.
        this.#accessTokens.set(accessToken, {
            expiresAt: Math.floor(expiresAt / 1000) * 1000,
            audience,
            session: { ...session, workosOrganizationId },
        });
        return accessToken;
    }

    /** Forgets every MCP session, so the next request naming one answers 404. */
    expireMcpSessions(): void {
        this.#mcpSessions.clear();
    }

    /** The latest claim, which a test approves or denies as the person would on the claim page. */
    get currentClaim(): FakeClaim | undefined {
        return this.claims.at(-1);
    }

    /** The code the claim page shows for the latest claim's current attempt; only meaningful once approved. */
    get currentUserCode(): string {
        const code = this.currentClaim?.attempts.at(-1)?.userCode;
        if (code === undefined) throw new Error('No fake claim attempt');
        return code;
    }

    /** Approves the latest claim on the page, picking the membership with `slug` (the first by default), or none with null; returns the code shown. */
    approveClaim(slug?: string | null): string {
        const claim = this.currentClaim;
        if (claim === undefined) throw new Error('No fake claim to approve');
        claim.status = 'approved';
        if (slug === null) claim.organization = null;
        else if (slug !== undefined) claim.organization = this.workosOrganizationIdOf(slug);
        return this.currentUserCode;
    }

    denyClaim(): void {
        const claim = this.currentClaim;
        if (claim !== undefined) claim.status = 'denied';
    }

    /** Marks an integration connected, as the dashboard does once the person finishes the provider's flow. */
    connectIntegration(slug: string, externalName = 'Acme workspace'): void {
        const row = this.integrations.find((candidate) => candidate.slug === slug);
        if (row === undefined) return;
        row.state = 'connected';
        row.externalName = externalName;
        row.connectedAt = new Date(this.now()).toISOString();
        row.connectUrl = undefined;
    }

    /**
     * Answers the next `times` requests under `pathPrefix` with `respond` instead of the real server. A `respond`
     * that throws is a dropped connection, and one whose promise never settles is a server that never answers.
     */
    failNext(pathPrefix: string, respond: () => Response | Promise<Response>, times = 1, method?: string): void {
        this.#faults.push(
            method === undefined ? { pathPrefix, remaining: times, respond } : { pathPrefix, remaining: times, respond, method },
        );
    }

    /** Requests received under a path prefix, oldest first. */
    requestsTo(pathPrefix: string): FakeRequestRecord[] {
        return this.requests.filter((request) => request.path.startsWith(pathPrefix));
    }

    /** Routes one request. Never throws: an unexpected request is a 404, as it would be on a real server. */
    async handle(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const body = request.body === null ? '' : await request.text();
        const record: FakeRequestRecord = {
            method: request.method,
            origin: url.origin,
            path: url.pathname,
            search: url.search,
            authorization: request.headers.get('authorization'),
            idempotencyKey: request.headers.get('idempotency-key'),
            userAgent: request.headers.get('user-agent'),
            sessionId: request.headers.get('mcp-session-id'),
            protocolVersion: request.headers.get('mcp-protocol-version'),
            body,
        };
        this.requests.push(record);
        this.onRequest?.(record);
        // As a real `fetch` does, a request aborted while in flight rejects instead of answering.
        request.signal.throwIfAborted();
        const fault = this.#faults.find(
            (candidate) =>
                candidate.remaining > 0 &&
                url.pathname.startsWith(candidate.pathPrefix) &&
                (candidate.method ?? request.method) === request.method,
        );
        if (fault !== undefined) {
            fault.remaining -= 1;
            return fault.respond();
        }

        if (url.pathname.startsWith('/.well-known/oauth-protected-resource') && request.method === 'GET') {
            const resourcePath = url.pathname.slice('/.well-known/oauth-protected-resource'.length);
            if (resourcePath !== '/v1' && resourcePath !== '/mcp') return json({ error: 'Not Found' }, 404);
            return json({ resource: `${url.origin}${resourcePath}`, authorization_servers: [this.authkitIssuer ?? url.origin] });
        }
        if (url.pathname === '/.well-known/oauth-authorization-server' && request.method === 'GET') return this.#authorizationServer(url);
        if (url.pathname === '/agent/identity' && request.method === 'POST') return this.#identity(parseJsonBody(body));
        if (url.pathname === '/agent/identity/claim' && request.method === 'POST') return this.#mintAttempt(parseJsonBody(body));
        if (url.pathname === '/agent/identity/claim/complete' && request.method === 'POST') return this.#completeClaim(parseJsonBody(body));
        if (url.pathname === '/oauth2/token' && request.method === 'POST') return this.#exchange(new URLSearchParams(body));
        if (url.pathname === '/oauth2/revoke' && request.method === 'POST') return this.#revoke(new URLSearchParams(body));
        if (url.pathname === '/api/cli/events' && request.method === 'POST') {
            if (this.telemetryHangs) return new Promise<Response>(() => undefined);
            const event = telemetryEventSchema.safeParse(parseJsonBody(body));
            if (!event.success) return json({ error: 'invalid_request' }, 400);
            this.telemetryEvents.push({ ...event.data, authorization: record.authorization });
            return new Response(null, { status: 204 });
        }
        if (url.pathname.startsWith('/v1/')) return this.#handleApi(request, url);
        if (url.pathname === '/mcp') return this.#handleMcp(request, body);
        return json({ error: 'Not Found' }, 404);
    }

    #authorizationServer(url: URL): Response {
        const metadata = {
            issuer: url.origin,
            token_endpoint: `${url.origin}/oauth2/token`,
            revocation_endpoint: `${url.origin}/oauth2/revoke`,
            jwks_uri: `${url.origin}/oauth2/jwks`,
        };
        if (this.agentAuthUnavailable) return json(metadata);
        return json({
            ...metadata,
            agent_auth: { identity_endpoint: `${url.origin}/agent/identity`, claim_endpoint: `${url.origin}/agent/identity/claim` },
        });
    }

    /** `POST /agent/identity`: `service_auth` registers a claim; `refresh` rotates an identity (the old refresh token is spent). */
    #identity(body: ReturnType<typeof JSON.parse>): Response {
        const parsed = z
            .union([
                z.object({ type: z.literal('service_auth'), login_hint: z.string() }),
                z.object({ type: z.literal('refresh'), refresh_token: z.string() }),
            ])
            .safeParse(body);
        if (!parsed.success) return agentError('invalid_request', 400);
        if (parsed.data.type === 'refresh') {
            const session = this.#refreshTokens.get(parsed.data.refresh_token);
            if (session === undefined) return agentError('invalid_refresh_token', 400);
            this.#refreshTokens.delete(parsed.data.refresh_token);
            return json({ identity: this.#identityBody(this.#issueIdentityFor(session)) });
        }
        if (this.serviceAuthDisabled) return agentError('service_auth_registration_disabled', 400);
        if (!/^[^@\s]+@[^@\s]+$/u.test(parsed.data.login_hint)) return agentError('invalid_login_hint', 400);
        if (this.registrationsRemaining <= 0)
            return json({ code: 'rate_limit_exceeded', message: 'Too many registrations', retry_after: 1800 }, 429);
        this.registrationsRemaining -= 1;
        this.#counter += 1;
        const claim: FakeClaim = {
            claimToken: `cat_claim_${this.#counter}_fake_secret`,
            email: parsed.data.login_hint,
            expiresAt: this.now() + 24 * 60 * 60 * 1000,
            status: this.autoApproveClaims ? 'approved' : 'unclaimed',
            organization: this.memberships[0]?.workosOrganizationId ?? null,
            attempts: [],
        };
        this.claims.push(claim);
        return json({ claim: { token: claim.claimToken, attempt: { verification_uri: this.#addAttempt(claim) } } });
    }

    /** Mints an attempt for `claim` and returns its claim page link, as Modem's configured claim page receives it. */
    #addAttempt(claim: FakeClaim): string {
        this.#counter += 1;
        this.#attemptsIssued += 1;
        // Claim page codes are two groups of four consonants: the first attempt shows BCDF-GHJK, the next BCDF-GHJL.
        const last = 'KLMNPQRSTVWXZ'[(this.#attemptsIssued - 1) % 13] ?? 'K';
        const attempt = {
            token: `cat_attempt_${this.#counter}`,
            userCode: `BCDF-GHJ${last}`,
            expiresAt: this.now() + CLAIM_ATTEMPT_LIFETIME_SECONDS * 1000,
        };
        claim.attempts.push(attempt);
        return `${this.claimPageOrigin}/cli/agent-claim?token=${attempt.token}`;
    }

    #claimFor(claimToken: string): FakeClaim | undefined {
        return this.claims.find((candidate) => candidate.claimToken === claimToken);
    }

    /** `POST /agent/identity/claim`: a new attempt for a claim, once the last one has lapsed. */
    #mintAttempt(body: ReturnType<typeof JSON.parse>): Response {
        const parsed = z.object({ type: z.literal('service_auth'), claim_token: z.string(), login_hint: z.string() }).safeParse(body);
        if (!parsed.success) return agentError('invalid_request', 400);
        const claim = this.#claimFor(parsed.data.claim_token);
        if (claim === undefined) return agentError('invalid_claim_token', 400);
        if (parsed.data.login_hint !== claim.email) return agentError('invalid_login_hint', 400);
        const refusal = this.#claimRefusal(claim);
        if (refusal !== undefined) return refusal;
        if (claim.attempts.length >= this.maxAttemptsPerClaim) return agentError('too_many_attempts', 400);
        return json({ attempt: { verification_uri: this.#addAttempt(claim) } });
    }

    #claimRefusal(claim: FakeClaim): Response | undefined {
        if (this.now() >= claim.expiresAt) return agentError('claim_expired', 400);
        if (claim.status === 'claimed') return agentError('already_claimed', 400);
        if (claim.status === 'denied') return agentError('claim_denied', 400);
        return undefined;
    }

    /** `POST /agent/identity/claim/complete`: the code from the current attempt's page, once the person approved. */
    #completeClaim(body: ReturnType<typeof JSON.parse>): Response {
        const parsed = z.object({ claim_token: z.string(), user_code: z.string() }).safeParse(body);
        if (!parsed.success) return agentError('invalid_request', 400);
        const claim = this.#claimFor(parsed.data.claim_token);
        if (claim === undefined) return agentError('invalid_claim_token', 400);
        const refusal = this.#claimRefusal(claim);
        if (refusal !== undefined) return refusal;
        const attempt = claim.attempts.at(-1);
        if (attempt === undefined || this.now() >= attempt.expiresAt) return agentError('user_code_expired', 400);
        if (claim.status !== 'approved') return agentError('claim_not_confirmed', 400);
        if (parsed.data.user_code !== attempt.userCode) return agentError('invalid_user_code', 400);
        if (claim.organization === null) return agentError('organization_selection_required', 400);
        claim.status = 'claimed';
        this.#counter += 1;
        return json({
            identity: this.#identityBody(
                this.#issueIdentityFor({ id: `agent_reg_${this.#counter}`, workosOrganizationId: claim.organization }),
            ),
        });
    }

    #identityBody(identity: { readonly assertion: string; readonly refreshToken: string }) {
        return { assertion: identity.assertion, refresh_token: { value: identity.refreshToken } };
    }

    /**
     * `POST /oauth2/token`: the JWT bearer grant, exchanging a live assertion for a five-minute access token whose
     * `aud` is the `resource` asked for. One with no `resource` is refused: WorkOS would mint it for the client id,
     * which no Modem server accepts.
     */
    #exchange(form: URLSearchParams): Response {
        if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return oauthError('unsupported_grant_type');
        const resource = form.get('resource');
        if (!resource) return oauthError('invalid_target', 'Every Modem token names its resource.');
        const entry = this.#assertions.get(form.get('assertion') ?? '');
        if (entry === undefined || this.now() >= entry.expiresAt)
            return oauthError('invalid_grant', 'The assertion is expired or revoked.');
        return json({
            access_token: this.#issueAccessToken(entry.session, resource),
            token_type: 'Bearer',
            expires_in: ACCESS_TOKEN_LIFETIME_SECONDS,
        });
    }

    /** `POST /oauth2/revoke`: ends the whole registration behind a refresh token; 200 for an unknown one too. */
    #revoke(form: URLSearchParams): Response {
        if (form.get('token_type_hint') !== 'refresh_token') return oauthError('unsupported_token_type');
        const session = this.#refreshTokens.get(form.get('token') ?? '');
        if (session !== undefined) {
            this.revokedSessions.push(session.id);
            for (const [token, entry] of this.#accessTokens) if (entry.session.id === session.id) this.#accessTokens.delete(token);
            for (const [token, entry] of this.#assertions) if (entry.session.id === session.id) this.#assertions.delete(token);
            for (const [token, entry] of this.#refreshTokens) if (entry.id === session.id) this.#refreshTokens.delete(token);
        }
        return new Response(null, { status: 200 });
    }

    /** The session behind a request's live access token, if it carries one minted for `audience`. */
    #personSession(request: Request, audience: string): FakeSession | undefined {
        const token = /^Bearer (.+)$/u.exec(request.headers.get('authorization') ?? '')?.[1];
        const entry = token === undefined ? undefined : this.#accessTokens.get(token);
        return entry !== undefined && entry.audience === audience && this.now() < entry.expiresAt ? entry.session : undefined;
    }

    /**
     * Who a request is and the organization it acts in: an API key (the first membership), a person whose
     * live token was minted for this server (`audience`) and an organization they still belong to, or nobody.
     * A token for another server or organization is refused exactly as an expired one is.
     */
    #authenticate(
        request: Request,
        audience: string,
    ): { readonly kind: 'api_key' | 'person'; readonly organization: FakeMembership } | undefined {
        const token = /^Bearer (.+)$/u.exec(request.headers.get('authorization') ?? '')?.[1];
        const first = this.memberships[0];
        if (token === FAKE_API_KEY) return first === undefined ? undefined : { kind: 'api_key', organization: first };
        const session = this.#personSession(request, audience);
        const organization = this.memberships.find((candidate) => candidate.workosOrganizationId === session?.workosOrganizationId);
        return session === undefined || organization === undefined ? undefined : { kind: 'person', organization };
    }

    #handleApi(request: Request, url: URL): Response {
        const caller = this.#authenticate(request, `${url.origin}/v1`);
        if (caller === undefined) return json({ code: 'UNAUTHORIZED', message: 'Invalid or expired API key' }, 401);
        const { organization } = caller;

        if (url.pathname === '/v1/whoami') {
            const identity = { organization: { id: organization.id, name: organization.name, slug: organization.slug } };
            if (caller.kind === 'api_key') return json(identity);
            return json({ ...identity, user: { ...this.person, role: organization.role, scopes: [] } });
        }
        if (url.pathname === '/v1/integrations' && request.method === 'GET') return this.#listIntegrations(url);
        if (url.pathname === '/v1/automation-templates' && request.method === 'GET') {
            const { slug, name, subtitle, requiredIntegrations } = FAKE_AUTOMATION_TEMPLATE;
            return json({ data: [{ slug, name, subtitle, requiredIntegrations }], totalCount: 1, page: 1, limit: 50 });
        }
        if (url.pathname === `/v1/automation-templates/${FAKE_AUTOMATION_TEMPLATE.slug}` && request.method === 'GET') {
            return json(FAKE_AUTOMATION_TEMPLATE);
        }
        if (url.pathname === '/v1/topics' && request.method === 'GET') {
            return json({ data: [FAKE_TOPIC], totalCount: 1, page: 1, limit: 20 });
        }
        return json({ code: 'NOT_FOUND', message: 'Not found' }, 404);
    }

    #listIntegrations(url: URL): Response {
        this.#integrationListReads += 1;
        const scheduled = this.connectAfterListReads;
        if (scheduled !== undefined && this.#integrationListReads >= scheduled.reads) {
            this.connectIntegration(scheduled.slug);
            this.connectAfterListReads = undefined;
        }
        const search = url.searchParams.get('search')?.toLowerCase();
        const state = url.searchParams.get('state');
        const limit = Number(url.searchParams.get('limit') ?? '20');
        const page = Number(url.searchParams.get('page') ?? '1');
        const matching = this.integrations
            .filter((row) => search === undefined || row.slug.includes(search) || row.displayName.toLowerCase().includes(search))
            .filter((row) => state === null || row.state === state)
            .sort((left, right) => right.displayName.localeCompare(left.displayName));
        return json({
            data: toProtocolValue(matching.slice((page - 1) * limit, page * limit)),
            totalCount: matching.length,
            page,
            limit,
        });
    }

    #handleMcp(request: Request, body: string): Response {
        if (this.#authenticate(request, `${new URL(request.url).origin}/mcp`) === undefined) {
            return new Response(JSON.stringify({ error: 'Unauthorized' }), {
                status: 401,
                headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="modem-mcp"' },
            });
        }
        const sessionId = request.headers.get('mcp-session-id');
        if (request.method === 'DELETE') {
            if (sessionId !== null) this.#mcpSessions.delete(sessionId);
            return new Response(null, { status: this.mcpUseSessions ? 200 : 405 });
        }
        if (request.method !== 'POST') return new Response(null, { status: 405 });

        let message: z.infer<typeof rpcRequestSchema>;
        try {
            message = rpcRequestSchema.parse(JSON.parse(body));
        } catch {
            return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
        }
        // A notification or a client's reply to a server request: accepted, nothing to answer.
        if (message.id === undefined || message.method === undefined) return new Response(null, { status: 202 });

        const responseHeaders = new Headers();
        if (message.method === 'initialize') {
            const requested = z.string().safeParse(message.params?.protocolVersion);
            const version =
                this.mcpProtocolVersion ??
                (requested.success && SUPPORTED_MCP_VERSIONS.includes(requested.data) ? requested.data : '2025-06-18');
            if (this.mcpUseSessions) {
                this.#counter += 1;
                const issued = `mcp_session_${this.#counter}`;
                this.#mcpSessions.add(issued);
                responseHeaders.set('mcp-session-id', issued);
            }
            return this.#respondRpc(
                message.id,
                { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'fake-modem', version: '1.0.0' } },
                responseHeaders,
                [],
            );
        }
        if (this.mcpUseSessions) {
            if (sessionId === null)
                return json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Mcp-Session-Id required' } }, 400);
            if (!this.#mcpSessions.has(sessionId))
                return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }, 404);
        }
        if (message.method === 'tools/list') {
            const pageSize = this.mcpToolPageSize ?? this.tools.length;
            const start = Number(z.string().safeParse(message.params?.cursor).data ?? '0');
            const end = start + pageSize;
            const result: CliProtocolObject = { tools: toProtocolValue(this.tools.slice(start, end)) };
            return this.#respondRpc(
                message.id,
                end < this.tools.length ? { ...result, nextCursor: String(end) } : result,
                responseHeaders,
                [],
            );
        }
        if (message.method === 'tools/call') {
            const call = toolCallParamsSchema.safeParse(message.params);
            if (!call.success || !this.tools.some((tool) => tool.name === call.data.name)) {
                return this.#respondRpcError(message.id, -32602, `Unknown tool: ${call.success ? call.data.name : ''}`);
            }
            return this.#respondRpc(
                message.id,
                this.#callTool(call.data.name, call.data.arguments ?? {}),
                responseHeaders,
                this.mcpProgressMessages,
            );
        }
        return this.#respondRpcError(message.id, -32601, `Method not found: ${message.method}`);
    }

    #callTool(name: string, input: CliProtocolObject): CliProtocolObject {
        if (name === 'modem_agent_invoke' || name === 'modem_agent_send_message') {
            const start = agentStartSchema.safeParse(input);
            if (!start.success) return toolError('Invalid input');
            const existing = this.agentRuns.find((run) => run.runId.endsWith(`:${start.data.idempotency_key}`));
            const conversationId = start.data.conversation_id ?? `0c9f8d7e-0000-4000-8000-00000000000${this.agentRuns.length + 1}`;
            const run: AgentRun = existing ?? {
                conversationId,
                runId: `chat:${conversationId}:mcp:${start.data.idempotency_key}`,
                prompt: start.data.prompt,
                status: 'working',
                polls: 0,
            };
            if (existing === undefined) this.agentRuns.push(run);
            return toolResult({ conversation_id: run.conversationId, run_id: run.runId, status: 'working' }, 'Run started.');
        }
        if (name === 'modem_agent_get_run' || name === 'modem_agent_cancel_run') {
            const reference = agentRunRefSchema.safeParse(input);
            const run = reference.success ? this.agentRuns.find((candidate) => candidate.runId === reference.data.run_id) : undefined;
            if (run === undefined) return toolError('Run not found');
            const handle = { conversation_id: run.conversationId, run_id: run.runId };
            if (name === 'modem_agent_cancel_run') {
                const wasWorking = run.status === 'working';
                if (wasWorking) run.status = 'cancelled';
                return toolResult({ ...handle, status: wasWorking ? 'cancelled' : 'already_terminal' }, 'Cancelled.');
            }
            run.polls += 1;
            if (run.status === 'working' && run.polls > this.agentPollsUntilComplete) run.status = this.agentOutcome;
            if (run.status === 'completed')
                return toolResult({ ...handle, status: 'completed', result: { text: this.agentAnswer } }, this.agentAnswer);
            if (run.status === 'failed') {
                return toolResult(
                    { ...handle, status: 'failed', error: { code: 'model_error', message: 'The model call failed', retryable: true } },
                    'Failed.',
                );
            }
            return toolResult({ ...handle, status: run.status }, `Run is ${run.status}.`);
        }
        if (name === 'modem_docs')
            return toolResult({ pages: [{ title: 'Getting started', url: 'https://modem.ai/docs/start' }] }, 'Getting started');
        if (name === 'update_topic') return toolResult({ updated: true, topicId: input.topicId ?? null }, 'Topic updated.');
        if (name === 'list_automations')
            return toolResult({ automations: [...this.automations] }, `${this.automations.length} automations.`);
        if (name === 'create_automation') {
            const slug = input.sourceDefaultTaskSlug;
            if (slug !== undefined && this.automations.some((automation) => automation.sourceDefaultTaskSlug === slug)) {
                return toolError('You already created an automation from this template. Delete or edit the existing automation instead.');
            }
            const automation = { ...input, id: `automation_${this.automations.length + 1}`, enabled: true };
            this.automations.push(automation);
            return toolResult(automation, 'Automation created.');
        }
        return toolResult({ echoed: input }, JSON.stringify(input));
    }

    #respondRpc(id: string | number, result: CliProtocolObject, headers: Headers, progress: readonly string[]): Response {
        const message = { jsonrpc: '2.0', id, result };
        if (this.mcpResponseMode === 'json') {
            headers.set('content-type', 'application/json');
            return new Response(JSON.stringify(message), { status: 200, headers });
        }
        headers.set('content-type', 'text/event-stream');
        const frames = [
            ': keep-alive\n\n',
            ...progress.map(
                (text) =>
                    `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 1, progress: 1, message: text } })}\n\n`,
            ),
            `event: message\nid: ${id}\ndata: ${JSON.stringify(message)}\n\n`,
        ];
        return new Response(frames.join(''), { status: 200, headers });
    }

    #respondRpcError(id: string | number, code: number, message: string): Response {
        return json({ jsonrpc: '2.0', id, error: { code, message } });
    }
}

function createIntegration(slug: string, displayName: string): FakeIntegration {
    return {
        slug,
        displayName,
        state: 'not-connected',
        healthIssues: [],
        events7d: 0,
        settingsUrl: `/settings/integrations/${slug}`,
        connectUrl: `/connect/${slug}`,
    };
}

function toolResult(structuredContent: CliProtocolObject, text: string): CliProtocolObject {
    return { content: [{ type: 'text', text }], structuredContent, isError: false };
}

function toolError(text: string): CliProtocolObject {
    return { content: [{ type: 'text', text }], isError: true };
}

function base64UrlJson(value: Record<string, CliProtocolValue>): string {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function oauthError(error: string, description?: string): Response {
    return json(description === undefined ? { error } : { error, error_description: description }, 400);
}

/** An Agent Registration error, shaped `{code, message}` as `auth.md` describes. */
function agentError(code: string, status: number): Response {
    return json({ code, message: `fake ${code}` }, status);
}

/** Serializes through JSON so `undefined` fields are omitted exactly as they would be on the wire. */
function toProtocolValue<Value>(value: Value): CliProtocolValue {
    return cliProtocolValueSchema.parse(JSON.parse(JSON.stringify(value)));
}

function json<Body>(body: Body, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
