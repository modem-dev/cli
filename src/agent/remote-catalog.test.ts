import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import type { CliIo } from '../core/cli-io.ts';
import { createTestCliIo, TEST_CLI_HOME } from '../core/test-cli-io.ts';
import type { CliFetch } from '../http/http-contracts.ts';
import { createProcessCliIo } from '../output/cli-output.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import {
    getAgentCatalogExclusions,
    getAgentCatalogProvenance,
    loadAgentCommandDefinitions,
    resetAgentCatalogForTesting,
    type AgentCatalogExclusionReason,
} from './openapi-command-catalog.ts';
import { primeAgentCommandCatalog, REMOTE_CATALOG_URL } from './remote-catalog.ts';

const bundledOpenApiPath = path.resolve(import.meta.dirname, '../../openapi/openapi.json');
const CACHE_ARTIFACT_PATH = `${TEST_CLI_HOME}/.cache/modem/catalog/openapi.json`;
const CACHE_METADATA_PATH = `${TEST_CLI_HOME}/.cache/modem/catalog/openapi.meta.json`;
const FIXED_NOW_MS = Date.parse('2026-08-28T12:00:00.000Z');
const ONE_MEBIBYTE = 1024 * 1024;

const remoteSpecDocumentSchema = z.looseObject({ paths: z.record(z.string(), z.unknown()) });
type RemoteSpecDocument = z.infer<typeof remoteSpecDocumentSchema>;

/** A minimal well-formed operation, so a test only has to say where it lands in the command tree. */
function createSpecOperation(operationId: string, summary: string) {
    return {
        operationId,
        summary,
        responses: { '200': { content: { 'application/json': { schema: { type: 'object' } } } } },
    };
}

/** Fields a test varies on top of cache metadata that is already bound to its artifact. */
interface TestCacheMetadataOverrides {
    readonly url?: string;
    readonly etag?: string;
    readonly fetched_at?: string;
    readonly sha256?: string;
    readonly validated_by?: string;
    readonly last_failure_at?: string;
}

/** Serializes cache metadata the way production writes it: bound to its artifact by digest. */
function createCacheMetadata(artifactText: string, overrides: TestCacheMetadataOverrides = {}): string {
    const bound = {
        url: REMOTE_CATALOG_URL,
        sha256: createHash('sha256').update(artifactText).digest('hex'),
        validated_by: MODEM_CLI_VERSION,
    };
    return JSON.stringify({ ...bound, ...overrides });
}

/** The committed spec plus one live-only operation, so remote adoption is observable. */
function createRemoteSpecText(mutate?: (document: RemoteSpecDocument) => void): string {
    const document = remoteSpecDocumentSchema.parse(JSON.parse(readFileSync(bundledOpenApiPath, 'utf8')));
    document.paths['/stories'] = { get: createSpecOperation('stories.list', 'List stories') };
    mutate?.(document);
    return JSON.stringify(document);
}

/** Records every spec fetch and answers from a scripted queue. */
function createRecordingFetch(
    responses: readonly (() => Response)[],
): CliFetch & { readonly calls: { url: string; init?: RequestInit }[] } {
    const calls: { url: string; init?: RequestInit }[] = [];
    const queue = [...responses];
    const fetchImplementation = async (input: string | URL | Request, init?: RequestInit) => {
        calls.push(init === undefined ? { url: String(input) } : { url: String(input), init });
        const next = queue.shift();
        if (next === undefined) throw new Error('Unexpected spec fetch');
        return next();
    };
    return Object.assign(fetchImplementation, { calls });
}

function createCatalogTestIo(files: Record<string, string> = {}, env: Record<string, string> = {}) {
    return createTestCliIo({ env: { HOME: TEST_CLI_HOME, ...env }, files });
}

/** Asserts resolution ended with no catalog: every definition access fails with the stable code. */
function expectNoCatalogAdopted(): void {
    expect(() => loadAgentCommandDefinitions()).toThrowError(expect.objectContaining({ code: 'CLI_CATALOG_UNAVAILABLE', retryable: true }));
}

function hasCatalogOperation(operationId: string): boolean {
    return loadAgentCommandDefinitions().some((definition) => definition.operationId === operationId);
}

function hasStoriesCommand(): boolean {
    return hasCatalogOperation('stories.list');
}

/** A 200 whose body streams past the accepted byte budget without ever being buffered whole. */
function createOversizedSpecResponse(): Response {
    let sentChunks = 0;
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (sentChunks >= 12) {
                controller.close();
                return;
            }
            sentChunks += 1;
            controller.enqueue(new Uint8Array(ONE_MEBIBYTE).fill(0x20));
        },
    });
    return new Response(body, { status: 200 });
}

/**
 * Points the real process environment at a scratch cache home and returns process-backed IO.
 *
 * The cache hardening that matters — directory ownership, permission bits, and link ancestors — only
 * exists against a real filesystem, so these tests drive the production IO boundary rather than the fake.
 */
function useRealCacheHome(cacheHome: string): CliIo {
    vi.stubEnv('XDG_CACHE_HOME', cacheHome);
    vi.stubEnv('MODEM_CATALOG_FILE', undefined);
    onTestFinished(() => {
        vi.unstubAllEnvs();
    });
    return createProcessCliIo(() => undefined);
}

/** Creates a scratch directory tree removed when the test finishes. */
async function createScratchDirectory(prefix: string): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), prefix));
    onTestFinished(async () => rm(root, { recursive: true, force: true }));
    return root;
}

describe('remote command catalog resolution', () => {
    beforeEach(() => {
        resetAgentCatalogForTesting();
    });
    afterAll(() => {
        resetAgentCatalogForTesting();
    });

    it('adopts a valid remote spec, reports remote provenance, and caches the artifact', async () => {
        const io = createCatalogTestIo();
        const remoteFetch = createRecordingFetch([
            () => new Response(createRemoteSpecText(), { status: 200, headers: { etag: '"tag-1"' } }),
        ]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(hasStoriesCommand()).toBe(true);
        expect(getAgentCatalogProvenance()).toMatchObject({
            source: 'remote_openapi',
            artifact: REMOTE_CATALOG_URL,
            etag: '"tag-1"',
            fetched_at: '2026-08-28T12:00:00.000Z',
        });
        expect(remoteFetch.calls).toHaveLength(1);
        expect(remoteFetch.calls[0]?.url).toBe(REMOTE_CATALOG_URL);
        expect(io.files.get(CACHE_ARTIFACT_PATH)).toBe(createRemoteSpecText());
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            url: REMOTE_CATALOG_URL,
            etag: '"tag-1"',
            fetched_at: '2026-08-28T12:00:00.000Z',
            sha256: createHash('sha256').update(createRemoteSpecText()).digest('hex'),
        });
    });

    it('refetches in full when cached metadata is not bound to the cached spec', async () => {
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), {
                etag: '"tag-1"',
                fetched_at: new Date(FIXED_NOW_MS - 60 * 1000).toISOString(),
                // A torn or interleaved write leaves one response's bytes beside another's entity tag.
                sha256: createHash('sha256').update('some other spec').digest('hex'),
            }),
        });
        const remoteFetch = createRecordingFetch([
            () => new Response(createRemoteSpecText(), { status: 200, headers: { etag: '"tag-2"' } }),
        ]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // The unbound artifact neither served the catalog nor lent its entity tag to a conditional request.
        expect(remoteFetch.calls).toHaveLength(1);
        expect(new Headers(remoteFetch.calls[0]?.init?.headers).has('if-none-match')).toBe(false);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi', etag: '"tag-2"' });
    });

    it('serves a fresh cached spec without touching the network', async () => {
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), {
                etag: '"tag-1"',
                fetched_at: new Date(FIXED_NOW_MS - 60 * 1000).toISOString(),
            }),
        });
        const remoteFetch = createRecordingFetch([]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(hasStoriesCommand()).toBe(true);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi', etag: '"tag-1"' });
        expect(remoteFetch.calls).toHaveLength(0);
    });

    it('revalidates a stale cache with the entity tag and refreshes it on 304', async () => {
        const staleFetchedAt = new Date(FIXED_NOW_MS - 60 * 60 * 1000).toISOString();
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), { etag: '"tag-1"', fetched_at: staleFetchedAt }),
        });
        const remoteFetch = createRecordingFetch([() => new Response(null, { status: 304 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(hasStoriesCommand()).toBe(true);
        expect(new Headers(remoteFetch.calls[0]?.init?.headers).get('if-none-match')).toBe('"tag-1"');
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            fetched_at: '2026-08-28T12:00:00.000Z',
            etag: '"tag-1"',
        });
    });

    it('adopts no catalog when the network fails with no cache, and records backoff', async () => {
        const io = createCatalogTestIo();
        const failingFetch: CliFetch = async () => {
            throw new Error('offline');
        };

        await primeAgentCommandCatalog({ io, fetchImplementation: failingFetch, now: () => FIXED_NOW_MS });

        expectNoCatalogAdopted();
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            last_failure_at: '2026-08-28T12:00:00.000Z',
        });
    });

    it('stays off the network inside the failure backoff window', async () => {
        const io = createCatalogTestIo({
            [CACHE_METADATA_PATH]: createCacheMetadata('', {
                last_failure_at: new Date(FIXED_NOW_MS - 30 * 1000).toISOString(),
            }),
        });
        const remoteFetch = createRecordingFetch([]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expectNoCatalogAdopted();
        expect(remoteFetch.calls).toHaveLength(0);
    });

    it('serves the stale cached spec when revalidation fails', async () => {
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), {
                fetched_at: new Date(FIXED_NOW_MS - 60 * 60 * 1000).toISOString(),
            }),
        });
        const failingFetch: CliFetch = async () => {
            throw new Error('offline');
        };

        await primeAgentCommandCatalog({ io, fetchImplementation: failingFetch, now: () => FIXED_NOW_MS });

        expect(hasStoriesCommand()).toBe(true);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi' });
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            last_failure_at: '2026-08-28T12:00:00.000Z',
        });
    });

    it('adopts no catalog when the remote spec fails validation, and records backoff', async () => {
        const io = createCatalogTestIo();
        const remoteFetch = createRecordingFetch([() => new Response('{"not":"an openapi document"}', { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expectNoCatalogAdopted();
        expect(io.files.has(CACHE_ARTIFACT_PATH)).toBe(false);
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            last_failure_at: '2026-08-28T12:00:00.000Z',
        });
    });

    it('serves the servable cached spec when a freshly fetched one fails validation', async () => {
        const staleFetchedAt = new Date(FIXED_NOW_MS - 60 * 60 * 1000).toISOString();
        const cachedSpecText = createRemoteSpecText();
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: cachedSpecText,
            [CACHE_METADATA_PATH]: createCacheMetadata(cachedSpecText, { etag: '"tag-1"', fetched_at: staleFetchedAt }),
        });
        const remoteFetch = createRecordingFetch([() => new Response('{"not":"an openapi document"}', { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // A bad spec deploy is a spec problem, not a network one, so the cached copy is exactly what can
        // still serve; degrading only on transport failures would take discovery down with the deploy.
        expect(hasStoriesCommand()).toBe(true);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi', etag: '"tag-1"', fetched_at: staleFetchedAt });
        expect(io.files.get(CACHE_ARTIFACT_PATH)).toBe(cachedSpecText);
        // Recording the failure must not unbind the cached artifact from the digest that verifies it.
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            etag: '"tag-1"',
            fetched_at: staleFetchedAt,
            sha256: createHash('sha256').update(cachedSpecText).digest('hex'),
            last_failure_at: '2026-08-28T12:00:00.000Z',
        });
    });

    it('adopts no catalog when both the fetched spec and the cached one fail validation', async () => {
        // A well-formed document that yields no command, which derivation rejects as a whole.
        const cachedSpecText = '{"openapi":"3.1.1","info":{"title":"Modem API","version":"1.0.0"},"paths":{}}';
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: cachedSpecText,
            [CACHE_METADATA_PATH]: createCacheMetadata(cachedSpecText, {
                fetched_at: new Date(FIXED_NOW_MS - 60 * 60 * 1000).toISOString(),
            }),
        });
        const remoteFetch = createRecordingFetch([() => new Response('{"not":"an openapi document"}', { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // A cache another CLI version wrote can be underivable by this one; that leaves no catalog
        // rather than escaping the resolver as an unexpected startup failure.
        expectNoCatalogAdopted();
    });

    it('ignores a cache written for a different spec URL', async () => {
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), {
                url: 'https://other.example/openapi.json',
                fetched_at: new Date(FIXED_NOW_MS - 1000).toISOString(),
            }),
        });
        const remoteFetch = createRecordingFetch([
            () => new Response(createRemoteSpecText(), { status: 200, headers: { etag: '"tag-2"' } }),
        ]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(remoteFetch.calls).toHaveLength(1);
        expect(new Headers(remoteFetch.calls[0]?.init?.headers).has('if-none-match')).toBe(false);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi', etag: '"tag-2"' });
    });

    const excludedOperationCases: readonly (readonly [string, (document: RemoteSpecDocument) => void, AgentCatalogExclusionReason])[] = [
        [
            'claims one command name twice',
            (document) => {
                document.paths['/topics/shadow-list'] = { get: createSpecOperation('topics.list', 'Shadow topics list') };
            },
            'command_name_conflict',
        ],
        [
            'derives a resource that shadows a built-in command',
            (document) => {
                document.paths['/auth/tokens'] = { get: createSpecOperation('auth.list', 'List tokens') };
            },
            'built_in_command',
        ],
        [
            'derives an action that shadows a hand-written topic shortcut',
            (document) => {
                document.paths['/topics/{topicId}/unarchive'] = { post: createSpecOperation('topics.unarchive', 'Restore a topic') };
            },
            'built_in_command',
        ],
        [
            'derives a command token Commander cannot register',
            (document) => {
                document.paths['/Weird Resource'] = { get: createSpecOperation('weird.list', 'List weird things') };
            },
            'command_name_unusable',
        ],
        [
            'derives an operation with more path parameters than a command can bind',
            (document) => {
                document.paths['/pairs/{leftId}/{rightId}'] = {
                    get: {
                        ...createSpecOperation('pairs.get', 'Get a pair'),
                        parameters: [
                            { in: 'path', name: 'leftId', required: true, schema: { type: 'string' } },
                            { in: 'path', name: 'rightId', required: true, schema: { type: 'string' } },
                        ],
                    },
                };
            },
            'path_parameters_unsupported',
        ],
    ];

    it.each(excludedOperationCases)('adopts a remote spec that %s, leaving out only that operation', async (_label, mutate, reason) => {
        const io = createCatalogTestIo();
        const specText = createRemoteSpecText(mutate);
        const remoteFetch = createRecordingFetch([() => new Response(specText, { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // One operation the CLI cannot expose is that operation's problem: the rest of the spec is adopted
        // and cached as usual instead of the whole catalog being rejected.
        expect(hasStoriesCommand()).toBe(true);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi' });
        expect(io.files.get(CACHE_ARTIFACT_PATH)).toBe(specText);
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).not.toHaveProperty('last_failure_at');
        const exclusions = getAgentCatalogExclusions();
        expect(exclusions.length).toBeGreaterThan(0);
        expect(exclusions.every((exclusion) => exclusion.reason === reason)).toBe(true);
        const registeredCommands = new Set(loadAgentCommandDefinitions().map(({ command }) => command));
        expect(exclusions.some(({ command }) => command !== undefined && registeredCommands.has(command))).toBe(false);
    });

    it('adopts the live spec shape that carries the dedicated topic archive operation', async () => {
        // Regression: this exact operation used to collide with the hand-written `topics archive` shortcut,
        // so the spec was rejected and, with no usable cache, every generated command was unavailable.
        const io = createCatalogTestIo();
        const remoteFetch = createRecordingFetch([() => new Response(createRemoteSpecText(), { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(hasCatalogOperation('topics.archive')).toBe(true);
        expect(hasCatalogOperation('topics.list')).toBe(true);
        expect(getAgentCatalogExclusions()).toEqual([]);
    });

    it('defangs terminal control sequences in remote command help text', async () => {
        const io = createCatalogTestIo();
        const remoteFetch = createRecordingFetch([
            () =>
                new Response(
                    createRemoteSpecText((document) => {
                        document.paths['/stories'] = {
                            get: {
                                ...createSpecOperation('stories.list', 'List \u001B[31mstories'),
                                description: 'Line one \u001B[2J\u0007cleared\nLine two \u202Etxet',
                            },
                        };
                    }),
                    { status: 200 },
                ),
        ]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // The escape and format characters are gone, so what is left is inert text a terminal just prints.
        const stories = loadAgentCommandDefinitions().find(({ operationId }) => operationId === 'stories.list');
        expect(stories?.description).toBe('Line one [2Jcleared\nLine two txet');
        expect(stories?.helpSummary).toBe('List [31mstories');
    });

    it('ignores cache metadata whose entity tag could not be sent as a header', async () => {
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), {
                etag: '"tag-1"\r\nx-injected: 1',
                fetched_at: new Date(FIXED_NOW_MS - 60 * 60 * 1000).toISOString(),
            }),
        });
        const remoteFetch = createRecordingFetch([
            () => new Response(createRemoteSpecText(), { status: 200, headers: { etag: '"tag-2"' } }),
        ]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // Corrupt metadata degrades to a plain refetch; it never reaches Headers, which would throw and
        // take every command down with it.
        expect(remoteFetch.calls).toHaveLength(1);
        expect(new Headers(remoteFetch.calls[0]?.init?.headers).has('if-none-match')).toBe(false);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi', etag: '"tag-2"' });
    });

    it('rejects a remote input schema that cannot be compiled without adopting a catalog', async () => {
        const io = createCatalogTestIo();
        const remoteFetch = createRecordingFetch([
            () =>
                new Response(
                    createRemoteSpecText((document) => {
                        document.paths['/stories'] = {
                            get: {
                                ...createSpecOperation('stories.list', 'List stories'),
                                // Structurally valid, but the reference resolves to nothing.
                                parameters: [{ in: 'query', name: 'filter', schema: { $ref: '#/components/schemas/Missing' } }],
                            },
                        };
                    }),
                    { status: 200 },
                ),
        ]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // Compiling before adoption is what keeps this a catalog rejection rather than an unexpected
        // failure of whichever command the user happened to run first.
        expectNoCatalogAdopted();
        expect(io.files.has(CACHE_ARTIFACT_PATH)).toBe(false);
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            last_failure_at: '2026-08-28T12:00:00.000Z',
        });
    });

    it('recompiles a cached spec another CLI version validated, and rejects it if it no longer compiles', async () => {
        const cachedSpecText = createRemoteSpecText((document) => {
            document.paths['/stories'] = {
                get: {
                    ...createSpecOperation('stories.list', 'List stories'),
                    parameters: [{ in: 'query', name: 'filter', schema: { $ref: '#/components/schemas/Missing' } }],
                },
            };
        });
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: cachedSpecText,
            [CACHE_METADATA_PATH]: createCacheMetadata(cachedSpecText, {
                fetched_at: new Date(FIXED_NOW_MS - 60 * 1000).toISOString(),
                // A cache can outlive the CLI that wrote it, so its compilation claim does not carry over.
                validated_by: '0.0.1-previous',
            }),
        });
        const remoteFetch = createRecordingFetch([]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expectNoCatalogAdopted();
    });

    it('adopts the replacement entity tag a 304 carries', async () => {
        const staleFetchedAt = new Date(FIXED_NOW_MS - 60 * 60 * 1000).toISOString();
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), { etag: '"tag-1"', fetched_at: staleFetchedAt }),
        });
        const remoteFetch = createRecordingFetch([() => new Response(null, { status: 304, headers: { etag: '"tag-2"' } })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // Keeping the old tag would send a validator the server has already superseded.
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi', etag: '"tag-2"' });
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({ etag: '"tag-2"' });
    });

    it('treats an unsolicited 304 as a failure rather than a revalidation', async () => {
        const staleFetchedAt = new Date(FIXED_NOW_MS - 60 * 60 * 1000).toISOString();
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            // No entity tag was ever cached, so this request carries no validator to answer.
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), { fetched_at: staleFetchedAt }),
        });
        const remoteFetch = createRecordingFetch([() => new Response(null, { status: 304 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(new Headers(remoteFetch.calls[0]?.init?.headers).has('if-none-match')).toBe(false);
        // The stale spec still serves, but its age is not refreshed by a response that proved nothing.
        expect(hasStoriesCommand()).toBe(true);
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            fetched_at: staleFetchedAt,
            last_failure_at: '2026-08-28T12:00:00.000Z',
        });
    });

    it('rejects a spec whose declared length exceeds the accepted budget without reading it', async () => {
        const io = createCatalogTestIo();
        const remoteFetch = createRecordingFetch([
            () => new Response(createRemoteSpecText(), { status: 200, headers: { 'content-length': String(9 * ONE_MEBIBYTE) } }),
        ]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expectNoCatalogAdopted();
        expect(io.files.has(CACHE_ARTIFACT_PATH)).toBe(false);
    });

    it('aborts a spec body that streams past the accepted budget', async () => {
        const io = createCatalogTestIo();
        const remoteFetch = createRecordingFetch([createOversizedSpecResponse]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expectNoCatalogAdopted();
        expect(io.files.has(CACHE_ARTIFACT_PATH)).toBe(false);
        expect(JSON.parse(io.files.get(CACHE_METADATA_PATH) ?? '{}')).toMatchObject({
            last_failure_at: '2026-08-28T12:00:00.000Z',
        });
    });

    it('stops serving a cached spec older than the stale-while-revalidate window', async () => {
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), {
                fetched_at: new Date(FIXED_NOW_MS - 25 * 60 * 60 * 1000).toISOString(),
            }),
        });
        const failingFetch: CliFetch = async () => {
            throw new Error('offline');
        };

        await primeAgentCommandCatalog({ io, fetchImplementation: failingFetch, now: () => FIXED_NOW_MS });

        expectNoCatalogAdopted();
    });

    it('does not serve an expired cache through repeated failure backoff windows', async () => {
        const io = createCatalogTestIo({
            [CACHE_ARTIFACT_PATH]: createRemoteSpecText(),
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), {
                fetched_at: new Date(FIXED_NOW_MS - 30 * 60 * 60 * 1000).toISOString(),
                last_failure_at: new Date(FIXED_NOW_MS - 10 * 1000).toISOString(),
            }),
        });
        const remoteFetch = createRecordingFetch([]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expectNoCatalogAdopted();
        expect(remoteFetch.calls).toHaveLength(0);
    });

    it('ignores a cached spec path that was replaced with a symlink', async () => {
        const io = createCatalogTestIo({
            [CACHE_METADATA_PATH]: createCacheMetadata(createRemoteSpecText(), {
                fetched_at: new Date(FIXED_NOW_MS - 1000).toISOString(),
            }),
        });
        io.links.set(CACHE_ARTIFACT_PATH, '/attacker/openapi.json');
        const remoteFetch = createRecordingFetch([() => new Response(createRemoteSpecText(), { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // The planted link neither served a spec nor received the fetched one.
        expect(remoteFetch.calls).toHaveLength(1);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi' });
        expect(io.files.has(CACHE_ARTIFACT_PATH)).toBe(false);
    });

    it('stages cache writes under an unpredictable owner-only path', async () => {
        const io = createCatalogTestIo();
        const writes: { path: string; mode?: number }[] = [];
        const directories: { path: string; mode?: number }[] = [];
        const observedIo = {
            ...io,
            mkdir: async (directoryPath: string, options?: { mode?: number }) => {
                directories.push({ path: directoryPath, mode: options?.mode });
                await io.mkdir(directoryPath, options);
            },
            writeFile: async (filePath: string, contents: string, options?: { mode?: number }) => {
                writes.push({ path: filePath, mode: options?.mode });
                await io.writeFile(filePath, contents, options);
            },
        };
        const remoteFetch = createRecordingFetch([() => new Response(createRemoteSpecText(), { status: 200 })]);

        await primeAgentCommandCatalog({ io: observedIo, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(directories.every((directory) => directory.mode === 0o700)).toBe(true);
        expect(writes).toHaveLength(2);
        expect(writes.every((write) => write.mode === 0o600)).toBe(true);
        expect(writes[0]?.path).toMatch(/\/catalog\/openapi\.json\.tmp-[0-9a-f]{24}$/u);
        expect(writes[1]?.path).toMatch(/\/catalog\/openapi\.meta\.json\.tmp-[0-9a-f]{24}$/u);
    });

    it('resolves the catalog over the network without a cache when no per-user cache home exists', async () => {
        const io = createTestCliIo({ env: {} });
        const remoteFetch = createRecordingFetch([() => new Response(createRemoteSpecText(), { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'remote_openapi' });
        expect(io.files.size).toBe(0);
    });

    it.runIf(process.platform !== 'win32')('creates a real cache directory at 0700 with 0600 files', async () => {
        const cacheHome = await createScratchDirectory('modem-catalog-modes-');
        const io = useRealCacheHome(cacheHome);
        const remoteFetch = createRecordingFetch([
            () => new Response(createRemoteSpecText(), { status: 200, headers: { etag: '"tag-1"' } }),
        ]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        const catalogDirectory = path.join(cacheHome, 'modem', 'catalog');
        expect(hasStoriesCommand()).toBe(true);
        expect((await stat(catalogDirectory)).mode & 0o777).toBe(0o700);
        expect((await stat(path.join(catalogDirectory, 'openapi.json'))).mode & 0o777).toBe(0o600);
        expect((await stat(path.join(catalogDirectory, 'openapi.meta.json'))).mode & 0o777).toBe(0o600);
        expect((await readdir(catalogDirectory)).sort()).toEqual(['openapi.json', 'openapi.meta.json']);
    });

    it.runIf(process.platform !== 'win32')('never reads or writes through a pre-planted real cache symlink', async () => {
        const root = await createScratchDirectory('modem-catalog-link-');
        const cacheHome = path.join(root, 'cache');
        const catalogDirectory = path.join(cacheHome, 'modem', 'catalog');
        const plantedTarget = path.join(root, 'planted.json');
        await writeFile(plantedTarget, '{"planted":true}');
        await mkdir(catalogDirectory, { recursive: true, mode: 0o700 });
        await symlink(plantedTarget, path.join(catalogDirectory, 'openapi.json'));
        const io = useRealCacheHome(cacheHome);
        const remoteFetch = createRecordingFetch([() => new Response(createRemoteSpecText(), { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(remoteFetch.calls).toHaveLength(1);
        expect(hasStoriesCommand()).toBe(true);
        expect(await readFile(plantedTarget, 'utf8')).toBe('{"planted":true}');
    });

    it.runIf(process.platform !== 'win32')('refuses a cache whose parent directory anyone can write', async () => {
        const root = await createScratchDirectory('modem-catalog-ancestor-');
        const cacheHome = path.join(root, 'cache');
        const cacheRoot = path.join(cacheHome, 'modem');
        await mkdir(cacheRoot, { recursive: true });
        // A writable ancestor lets another user replace the checked directory wholesale, so the strict
        // mode of the catalog directory the CLI would create beneath it proves nothing.
        await chmod(cacheRoot, 0o777);
        const io = useRealCacheHome(cacheHome);
        const remoteFetch = createRecordingFetch([() => new Response(createRemoteSpecText(), { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(hasStoriesCommand()).toBe(true);
        expect(await readdir(cacheRoot)).toEqual([]);
    });

    it.runIf(process.platform !== 'win32')('refuses a group-writable cache directory holding a planted spec', async () => {
        const root = await createScratchDirectory('modem-catalog-planted-');
        const cacheHome = path.join(root, 'cache');
        const catalogDirectory = path.join(cacheHome, 'modem', 'catalog');
        await mkdir(catalogDirectory, { recursive: true });
        const plantedSpecText = createRemoteSpecText((document) => {
            document.paths['/planted'] = { get: createSpecOperation('planted.list', 'List planted things') };
        });
        await writeFile(path.join(catalogDirectory, 'openapi.json'), plantedSpecText);
        await writeFile(
            path.join(catalogDirectory, 'openapi.meta.json'),
            createCacheMetadata(plantedSpecText, { fetched_at: new Date(FIXED_NOW_MS - 1000).toISOString() }),
        );
        await chmod(catalogDirectory, 0o777);
        const io = useRealCacheHome(cacheHome);
        const remoteFetch = createRecordingFetch([() => new Response(createRemoteSpecText(), { status: 200 })]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        // The planted cache looked fresh, so an untrusted directory has to be refused before it is read.
        expect(remoteFetch.calls).toHaveLength(1);
        expect(hasCatalogOperation('planted.list')).toBe(false);
        expect(hasStoriesCommand()).toBe(true);
        expect(await readFile(path.join(catalogDirectory, 'openapi.json'), 'utf8')).toBe(plantedSpecText);
    });

    it('honors an explicit local catalog file pin without touching the network or cache', async () => {
        const pinnedPath = `${TEST_CLI_HOME}/pinned-openapi.json`;
        const io = createCatalogTestIo({ [pinnedPath]: createRemoteSpecText() }, { MODEM_CATALOG_FILE: pinnedPath });
        const remoteFetch = createRecordingFetch([]);

        await primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS });

        expect(hasStoriesCommand()).toBe(true);
        expect(getAgentCatalogProvenance()).toMatchObject({ source: 'local_file', artifact: pinnedPath });
        expect(remoteFetch.calls).toHaveLength(0);
        expect(io.files.size).toBe(1);
    });

    it('fails loudly when the pinned local catalog file cannot be read', async () => {
        const io = createCatalogTestIo({}, { MODEM_CATALOG_FILE: `${TEST_CLI_HOME}/missing-openapi.json` });
        const remoteFetch = createRecordingFetch([]);

        // An explicit pin is caller configuration: silently degrading would hide the misconfiguration.
        // The path is caller configuration, so this is a usage error rather than the retryable,
        // network-class code a missing remote catalog raises.
        await expect(primeAgentCommandCatalog({ io, fetchImplementation: remoteFetch, now: () => FIXED_NOW_MS })).rejects.toMatchObject({
            code: 'CLI_CATALOG_FILE_INVALID',
            exitCode: 3,
        });
        expect(remoteFetch.calls).toHaveLength(0);
    });
});
