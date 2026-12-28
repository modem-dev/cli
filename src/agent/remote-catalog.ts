import { createHash, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { MODEM_PRODUCTION_API_URL, resolveModemOrigins } from '../auth/cli-config.ts';
import { CliExit } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import type { CliFetch } from '../http/http-contracts.ts';
import { isValidHttpHeaderValue } from '../http/http-header-value.ts';
import { isProcessBackedCliIo, resolveModemCacheDirectory } from '../output/command-output.ts';
import { MODEM_CLI_VERSION } from '../package-assets.ts';
import { readBoundedUtf8Chunks } from '../safety/bounded-text-input.ts';
import { assertNoSymlinkOrJunctionAncestors } from '../safety/fs-containment.ts';
import { precompileAgentCommandValidators } from './command-input-validation.ts';
import { adoptAgentCatalog, deriveAgentCatalog, type AgentCatalogProvenance, type DerivedAgentCatalog } from './openapi-command-catalog.ts';

/** The unauthenticated public spec endpoint the remote command catalog is fetched from. */
export const REMOTE_CATALOG_URL = new URL('openapi.json', MODEM_PRODUCTION_API_URL).toString();

/**
 * The spec this invocation's API serves. It follows `MODEM_API_URL`, so commands are generated from the
 * same deployment requests go to; the cache records the URL and is ignored for any other.
 */
function resolveRemoteCatalogUrl(io: CliIo): string {
    return new URL('openapi.json', resolveModemOrigins(io).apiUrl).toString();
}
/** How long a fetched spec serves without revalidation, matching the endpoint's `max-age`. */
const REMOTE_CATALOG_FRESH_MS = 5 * 60 * 1000;
/**
 * How long a cached spec may still be served after a failed refresh, matching the endpoint's
 * `stale-while-revalidate`. Past this window the catalog is reported unavailable instead, so a long
 * outage cannot pin the CLI to an indefinitely old catalog.
 */
const REMOTE_CATALOG_MAX_STALE_MS = 24 * 60 * 60 * 1000;
/** How long after a failed fetch or invalid spec the CLI stays off the network, so repeated runs stay fast. */
const REMOTE_CATALOG_FAILURE_BACKOFF_MS = 60 * 1000;
/** Upper bound on accepted spec bytes; the live spec is two orders of magnitude below this. */
const REMOTE_CATALOG_MAX_BYTES = 8 * 1024 * 1024;
/** Network budget for one spec fetch; a slower link degrades to the cached catalog. */
const REMOTE_CATALOG_TIMEOUT_MS = 3500;
/** Environment variable naming a local spec file that replaces remote resolution entirely. */
const CATALOG_FILE_ENVIRONMENT_VARIABLE = 'MODEM_CATALOG_FILE';
/** Mode for the catalog cache directory: reachable by its owner only. */
const CATALOG_CACHE_DIRECTORY_MODE = 0o700;
/** Mode for cached spec and metadata files: readable and writable by their owner only. */
const CATALOG_CACHE_FILE_MODE = 0o600;
/** Permission bits that must never be set on the catalog cache directory, which the CLI creates itself at 0700. */
const CATALOG_CACHE_FORBIDDEN_MODE_BITS = 0o077;
/**
 * Permission bits that must never be set on a cache ancestor.
 *
 * Ancestors are shared, pre-existing directories (`~`, `~/.cache`) that are conventionally world
 * readable, so only write access by anyone else is disqualifying: that is what would let another
 * user swap a checked directory for one of their own between the check and the read or write.
 */
const CATALOG_CACHE_ANCESTOR_FORBIDDEN_MODE_BITS = 0o022;
/** Upper bound on a cached entity tag, past which the metadata is treated as corrupt. */
const MAX_CACHED_ETAG_LENGTH = 256;

const cacheMetadataSchema = z.object({
    url: z.string(),
    // The cache file is local state a corrupt write or another tool can garble, and this value is sent
    // back as a request header. Anything that is not a sendable header value invalidates the metadata
    // rather than reaching `Headers`, which throws on a control character and would fail every command.
    etag: z.string().max(MAX_CACHED_ETAG_LENGTH).refine(isValidHttpHeaderValue, 'etag is not a valid HTTP header value').optional(),
    fetched_at: z.string().optional(),
    /** SHA-256 of the cached artifact, binding this metadata to exactly the bytes it describes. */
    sha256: z.string().optional(),
    /** CLI version that compiled this artifact's schemas; another version must compile them again. */
    validated_by: z.string().optional(),
    last_failure_at: z.string().optional(),
});
type RemoteCatalogCacheMetadata = z.infer<typeof cacheMetadataSchema>;

/** Dependencies the remote catalog resolver needs; `now` exists for deterministic tests. */
export interface RemoteCatalogDependencies {
    readonly io: CliIo;
    readonly fetchImplementation: CliFetch;
    readonly now?: () => number;
}

/** One spec artifact obtained from the cache or the network, plus whether it still needs persisting. */
interface RemoteCatalogArtifact {
    readonly text: string;
    readonly etag?: string;
    readonly fetchedAt: string;
    /** True when the artifact or its freshness changed and the disk cache should be rewritten. */
    readonly persist: boolean;
    /** True when this CLI version already compiled these exact bytes' schemas, recorded with the cache. */
    readonly precompiled: boolean;
}

/** One cache read: the parsed metadata, plus the artifact text when it was readable and matched its digest. */
interface RemoteCatalogCacheEntry {
    readonly text?: string;
    readonly metadata: RemoteCatalogCacheMetadata;
}

/** Where the catalog cache lives, plus the trusted directory its ancestors are checked up to. */
interface RemoteCatalogCachePaths {
    readonly boundaryDirectory: string;
    readonly directory: string;
    readonly artifactPath: string;
    readonly metadataPath: string;
}

/**
 * Resolves the live API spec and installs it as this process's command catalog.
 *
 * The CLI ships no spec: resolution is remote with a disk cache. A cache younger than the endpoint's
 * `max-age` serves without touching the network, a stale cache revalidates with `If-None-Match`, and
 * any failure — offline, timeout, a non-200, an oversized body, or a spec that fails catalog
 * validation — degrades to the cached copy. A cached spec keeps serving across failures only inside
 * the endpoint's `stale-while-revalidate` window; older than that it is discarded, so repeated
 * failure/backoff cycles cannot pin an indefinitely stale catalog. When nothing resolves, no catalog
 * is adopted and generated commands fail with one stable, retryable `CLI_CATALOG_UNAVAILABLE` code.
 * The network path never throws: a bad spec deploy or a dead network degrades discovery freshness,
 * not the CLI. An explicit `MODEM_CATALOG_FILE` pin is caller configuration, so its failures do
 * throw instead of being silently absorbed.
 */
export async function primeAgentCommandCatalog(dependencies: RemoteCatalogDependencies): Promise<void> {
    const { io } = dependencies;
    const pinnedCatalogFile = io.env[CATALOG_FILE_ENVIRONMENT_VARIABLE]?.trim();
    if (pinnedCatalogFile) {
        await adoptPinnedCatalogFile(dependencies, pinnedCatalogFile);
        return;
    }

    const artifact = await resolveRemoteCatalogArtifact(dependencies);
    if (artifact === undefined) return;
    try {
        const derived = deriveAgentCatalog(artifact.text, 'Remote');
        // Compile every validator the catalog needs before adoption. A schema Ajv cannot compile — an
        // unresolvable `$ref`, a malformed keyword — would otherwise surface only when someone ran that
        // command, with no other catalog available to fall back to. The step is skipped
        // only for bytes this exact CLI version already compiled and recorded as such in the cache,
        // since paying Ajv on every invocation would roughly double startup; a CLI upgrade drops that
        // claim and compiles again, at most for the few runs before the cache is next rewritten.
        if (!artifact.precompiled) precompileAgentCommandValidators(derived.definitions);
        adoptAgentCatalog(derived, createRemoteCatalogProvenance(derived, artifact, resolveRemoteCatalogUrl(io)));
    } catch {
        // An invalid remote spec leaves the CLI without a catalog rather than crashing startup; back off
        // so every run in the failure window is not spent refetching the same bad artifact. The cache is
        // read again here rather than threaded through resolution because this path is the rare one, and
        // what it needs is exactly what resolution already discarded: the metadata that binds the cached
        // spec to its digest, entity tag, and age, none of which a failure record may destroy.
        const cached = await readCatalogCache(dependencies);
        await recordCatalogFailure(dependencies, cached);
        adoptServableCachedCatalog(dependencies, cached, artifact.text);
        return;
    }
    if (artifact.persist) await writeCatalogCache(dependencies, artifact);
}

/**
 * Records a resolution failure for backoff without unbinding whatever the cache still holds.
 *
 * The failure timestamp is written onto the existing metadata rather than replacing it: dropping the
 * recorded digest would leave the cached artifact unverifiable, so a spec that could still have served
 * through the outage would be discarded by the very record of that outage.
 *
 * Two runs of the CLI can still interleave here — a slow failing run may land its metadata after a fast
 * successful one and describe the wrong artifact. That race is accepted rather than locked against: the
 * mismatch only costs one full refetch, since an artifact whose digest does not match its metadata is
 * discarded and fetched again on the first run past the 60-second backoff window.
 */
async function recordCatalogFailure(dependencies: RemoteCatalogDependencies, cached: RemoteCatalogCacheEntry | undefined): Promise<void> {
    const failureMetadata = cached?.metadata ?? { url: resolveRemoteCatalogUrl(dependencies.io) };
    await writeCacheMetadata(dependencies, { ...failureMetadata, last_failure_at: nowIso(dependencies) });
}

/**
 * Falls back to the cached spec after the resolved one failed derivation or compilation.
 *
 * A rejected artifact is a spec problem, not a network one, so the cached copy is exactly the thing that
 * can still serve — but only when it is different bytes: on a cache hit the artifact that just failed is
 * the cache, and deriving it a second time would fail identically. The attempt is itself guarded because
 * a cache written by another CLI version can be underivable by this one, and a bad cache must leave the
 * CLI without a catalog rather than escape as an unexpected startup crash.
 */
function adoptServableCachedCatalog(
    dependencies: RemoteCatalogDependencies,
    cached: RemoteCatalogCacheEntry | undefined,
    rejectedText: string,
): void {
    const fallback = servableStaleArtifact(cached, (dependencies.now ?? Date.now)());
    if (fallback === undefined || fallback.text === rejectedText) return;
    try {
        const derived = deriveAgentCatalog(fallback.text, 'Remote');
        if (!fallback.precompiled) precompileAgentCommandValidators(derived.definitions);
        adoptAgentCatalog(derived, createRemoteCatalogProvenance(derived, fallback, resolveRemoteCatalogUrl(dependencies.io)));
    } catch {
        // Nothing left to fall back to; generated commands report the catalog as unavailable.
    }
}

/** Describes one adopted remote artifact, dropping an entity tag the cache or response never carried. */
function createRemoteCatalogProvenance(
    derived: DerivedAgentCatalog,
    artifact: RemoteCatalogArtifact,
    catalogUrl: string,
): AgentCatalogProvenance {
    const provenance: AgentCatalogProvenance = {
        source: 'remote_openapi',
        artifact: catalogUrl,
        openapi_version: derived.openapiVersion,
        api_title: derived.apiTitle,
        api_version: derived.apiVersion,
        sha256: derived.sha256,
        fetched_at: artifact.fetchedAt,
    };
    return artifact.etag === undefined ? provenance : { ...provenance, etag: artifact.etag };
}

/**
 * Adopts an explicitly pinned local spec file as this process's command catalog.
 *
 * The pin exists for offline tests, CI, and spec development. It bypasses the network and the disk
 * cache entirely, and unlike the network path it fails loudly: a missing or invalid pinned file is a
 * configuration error the caller must see, not a freshness degradation to absorb.
 *
 * An unreadable pin is a caller mistake — a wrong or unreachable path — so it exits 3 under its own
 * `CLI_CATALOG_FILE_INVALID` code rather than borrowing the retryable, network-class
 * `CLI_CATALOG_UNAVAILABLE`, which would tell an agent to retry a path that will never appear.
 * Bad *contents* keep raising `deriveAgentCatalog`'s own `CLI_CATALOG_INVALID`.
 */
async function adoptPinnedCatalogFile(dependencies: RemoteCatalogDependencies, pinnedPath: string): Promise<void> {
    const absolutePath = path.resolve(pinnedPath);
    let artifactText: string;
    try {
        artifactText = await dependencies.io.readFile(absolutePath, { maxBytes: REMOTE_CATALOG_MAX_BYTES });
    } catch (cause) {
        throw new CliExit(`The pinned OpenAPI catalog file could not be read: ${absolutePath}`, 3, {
            code: 'CLI_CATALOG_FILE_INVALID',
            cause,
        });
    }
    const derived = deriveAgentCatalog(artifactText, 'Local');
    precompileAgentCommandValidators(derived.definitions);
    adoptAgentCatalog(derived, {
        source: 'local_file',
        artifact: absolutePath,
        openapi_version: derived.openapiVersion,
        api_title: derived.apiTitle,
        api_version: derived.apiVersion,
        sha256: derived.sha256,
    });
}

/** Serves the cached artifact when fresh, otherwise revalidates or refetches it from the network. */
async function resolveRemoteCatalogArtifact(dependencies: RemoteCatalogDependencies): Promise<RemoteCatalogArtifact | undefined> {
    const nowMs = (dependencies.now ?? Date.now)();
    const cached = await readCatalogCache(dependencies);
    const fetchedAtMs = Date.parse(cached?.metadata.fetched_at ?? '');
    if (cached?.text !== undefined && Number.isFinite(fetchedAtMs) && nowMs - fetchedAtMs < REMOTE_CATALOG_FRESH_MS) {
        return cachedArtifact(cached.text, cached.metadata, false);
    }
    const lastFailureMs = Date.parse(cached?.metadata.last_failure_at ?? '');
    if (Number.isFinite(lastFailureMs) && nowMs - lastFailureMs < REMOTE_CATALOG_FAILURE_BACKOFF_MS) {
        return servableStaleArtifact(cached, nowMs);
    }
    return fetchRemoteCatalogArtifact(dependencies, cached);
}

/** Fetches the spec, honoring a cached entity tag; every failure degrades to the stale cache when servable. */
async function fetchRemoteCatalogArtifact(
    dependencies: RemoteCatalogDependencies,
    cached: RemoteCatalogCacheEntry | undefined,
): Promise<RemoteCatalogArtifact | undefined> {
    const conditionalEtag = cached?.text === undefined ? undefined : cached.metadata.etag;
    let response: Response;
    try {
        // Header construction stays inside the guarded region. `Headers` throws on a value it cannot send,
        // and the catalog resolver's whole contract is that nothing here escapes to fail the command.
        const headers = new Headers({ accept: 'application/json' });
        if (conditionalEtag !== undefined) headers.set('if-none-match', conditionalEtag);
        response = await dependencies.fetchImplementation(resolveRemoteCatalogUrl(dependencies.io), {
            headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(REMOTE_CATALOG_TIMEOUT_MS),
        });
    } catch {
        return degradeToStaleCache(dependencies, cached);
    }
    // A 304 only means "your copy is current" in answer to a validator this request actually sent.
    // Unsolicited, it is a protocol violation that would otherwise refresh `fetched_at` on every retry
    // and keep an unverified cached spec alive past the stale window, so it degrades like any failure.
    if (response.status === 304 && cached?.text !== undefined && conditionalEtag !== undefined) {
        // RFC 9110 lets a 304 carry a replacement validator; keeping the old one would send a stale
        // entity tag on the next request and force a full download the server just avoided.
        const revalidated: RemoteCatalogArtifact = {
            text: cached.text,
            fetchedAt: nowIso(dependencies),
            persist: true,
            precompiled: isPrecompiledByThisCli(cached.metadata),
        };
        return { ...revalidated, etag: normalizeResponseEtag(response.headers.get('etag')) ?? conditionalEtag };
    }
    if (response.status !== 200) return degradeToStaleCache(dependencies, cached);
    let text: string;
    try {
        text = await readBoundedSpecText(response);
    } catch {
        return degradeToStaleCache(dependencies, cached);
    }
    const responseEtag = normalizeResponseEtag(response.headers.get('etag'));
    const fetched: RemoteCatalogArtifact = { text, fetchedAt: nowIso(dependencies), persist: true, precompiled: false };
    return responseEtag === undefined ? fetched : { ...fetched, etag: responseEtag };
}

/** Keeps only an entity tag that can be cached and later replayed as a conditional request header. */
function normalizeResponseEtag(value: string | null): string | undefined {
    if (value === null || value.length > MAX_CACHED_ETAG_LENGTH || !isValidHttpHeaderValue(value)) return undefined;
    return value;
}

/**
 * Reads the response body under a hard byte budget without ever materializing an oversized one.
 *
 * The endpoint is remote content, so a declared `content-length` is only a cheap early reject: the
 * budget is also enforced chunk by chunk as the stream is consumed, and the reader throws — cancelling
 * the body — the moment the accumulated byte count crosses it.
 *
 * The request's `AbortSignal.timeout` keeps governing this read: `response.body` is the request's own
 * stream, which fetch errors when the signal fires, so a 200 that stalls or drip-feeds its body is cut
 * off at the same deadline as a slow connection and degrades through the caller's catch.
 */
async function readBoundedSpecText(response: Response): Promise<string> {
    const declaredBytes = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredBytes) && declaredBytes > REMOTE_CATALOG_MAX_BYTES) {
        throw new Error(`Remote spec declares more than ${REMOTE_CATALOG_MAX_BYTES} bytes`);
    }
    const body = response.body;
    if (body === null) throw new Error('Remote spec response carried no body');
    return readBoundedUtf8Chunks(body, REMOTE_CATALOG_MAX_BYTES);
}

/** Records the failure for backoff and serves the cached spec only while it is still servable. */
async function degradeToStaleCache(
    dependencies: RemoteCatalogDependencies,
    cached: RemoteCatalogCacheEntry | undefined,
): Promise<RemoteCatalogArtifact | undefined> {
    await recordCatalogFailure(dependencies, cached);
    return servableStaleArtifact(cached, (dependencies.now ?? Date.now)());
}

/**
 * Returns the cached artifact when it may still stand in for a failed refresh.
 *
 * Serving a stale spec keeps discovery working through a transient outage, but only for as long as the
 * endpoint itself sanctions (`stale-while-revalidate`). Beyond that the caller adopts no catalog at
 * all, so commands fail with an explicit retryable error rather than an unbounded amount of drift.
 */
function servableStaleArtifact(cached: RemoteCatalogCacheEntry | undefined, nowMs: number): RemoteCatalogArtifact | undefined {
    if (cached?.text === undefined) return undefined;
    const fetchedAtMs = Date.parse(cached.metadata.fetched_at ?? '');
    if (!Number.isFinite(fetchedAtMs) || nowMs - fetchedAtMs >= REMOTE_CATALOG_MAX_STALE_MS) return undefined;
    return cachedArtifact(cached.text, cached.metadata, false);
}

/** Shapes one cache hit as an artifact, dropping absent optional fields. */
function cachedArtifact(text: string, metadata: RemoteCatalogCacheMetadata, persist: boolean): RemoteCatalogArtifact {
    const artifact: RemoteCatalogArtifact = {
        text,
        fetchedAt: metadata.fetched_at ?? new Date(0).toISOString(),
        persist,
        precompiled: isPrecompiledByThisCli(metadata),
    };
    return metadata.etag === undefined ? artifact : { ...artifact, etag: metadata.etag };
}

/** Reads the cached spec and its metadata; any unsafe, unreadable, or mismatched cache reads as absent. */
async function readCatalogCache(dependencies: RemoteCatalogDependencies): Promise<RemoteCatalogCacheEntry | undefined> {
    const paths = resolveCatalogCachePaths(dependencies.io);
    if (paths === undefined) return undefined;
    try {
        await assertCatalogCachePathsSafe(dependencies.io, paths);
    } catch {
        return undefined;
    }
    let metadata: RemoteCatalogCacheMetadata;
    try {
        const metadataResult = cacheMetadataSchema.safeParse(
            JSON.parse(await dependencies.io.readFile(paths.metadataPath, { maxBytes: 64 * 1024 })),
        );
        if (!metadataResult.success || metadataResult.data.url !== resolveRemoteCatalogUrl(dependencies.io)) return undefined;
        metadata = metadataResult.data;
    } catch {
        return undefined;
    }
    let text: string;
    try {
        text = await dependencies.io.readFile(paths.artifactPath, { maxBytes: REMOTE_CATALOG_MAX_BYTES });
    } catch {
        return { metadata };
    }
    // The artifact and its metadata are separate files replaced by separate renames, so a crash or two
    // concurrent startups can leave one response's bytes beside another's entity tag and timestamp. The
    // recorded digest is what makes that pair verifiable: an unbound artifact is discarded rather than
    // served, and its entity tag is never sent, so the next run refetches the spec in full.
    if (metadata.sha256 !== digestSpecText(text)) return { metadata };
    return { text, metadata };
}

/** True when this exact CLI version recorded that it compiled the cached artifact's schemas. */
function isPrecompiledByThisCli(metadata: RemoteCatalogCacheMetadata): boolean {
    return metadata.validated_by === MODEM_CLI_VERSION;
}

/** The digest recorded in cache metadata, binding one metadata record to one artifact. */
function digestSpecText(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

/** Persists one validated spec artifact and its metadata; cache failures never surface. */
async function writeCatalogCache(dependencies: RemoteCatalogDependencies, artifact: RemoteCatalogArtifact): Promise<void> {
    const written = await writeCatalogCacheFile(dependencies, (paths) => ({ targetPath: paths.artifactPath, contents: artifact.text }));
    if (!written) return;
    const metadata: RemoteCatalogCacheMetadata = {
        url: resolveRemoteCatalogUrl(dependencies.io),
        fetched_at: artifact.fetchedAt,
        sha256: digestSpecText(artifact.text),
        validated_by: MODEM_CLI_VERSION,
    };
    await writeCacheMetadata(dependencies, artifact.etag === undefined ? metadata : { ...metadata, etag: artifact.etag });
}

/** Atomically replaces the cache metadata; cache failures never surface. */
async function writeCacheMetadata(dependencies: RemoteCatalogDependencies, metadata: RemoteCatalogCacheMetadata): Promise<void> {
    await writeCatalogCacheFile(dependencies, (paths) => ({ targetPath: paths.metadataPath, contents: `${JSON.stringify(metadata)}\n` }));
}

/**
 * Writes one cache file through an exclusive owner-only staging path and an atomic rename.
 *
 * The cache directory is created mode 0700 and re-checked for link leaves after creation, the staging
 * name is unpredictable so a pre-planted path cannot be guessed, and the file itself is mode 0600.
 * Every failure is swallowed: the catalog cache is an optimization, never a reason to fail a command.
 */
async function writeCatalogCacheFile(
    dependencies: RemoteCatalogDependencies,
    selectTarget: (paths: RemoteCatalogCachePaths) => { readonly targetPath: string; readonly contents: string },
): Promise<boolean> {
    const paths = resolveCatalogCachePaths(dependencies.io);
    if (paths === undefined) return false;
    const { targetPath, contents } = selectTarget(paths);
    const temporaryPath = `${targetPath}.tmp-${randomBytes(12).toString('hex')}`;
    try {
        await assertCatalogCachePathsSafe(dependencies.io, paths);
        await dependencies.io.mkdir(paths.directory, { mode: CATALOG_CACHE_DIRECTORY_MODE });
        // Re-check after creation so neither the staging write nor the rename follows a link planted meanwhile.
        await assertCatalogCachePathsSafe(dependencies.io, paths);
        await dependencies.io.writeFile(temporaryPath, contents, { mode: CATALOG_CACHE_FILE_MODE });
        await dependencies.io.renameFile(temporaryPath, targetPath);
        return true;
    } catch {
        await dependencies.io.removeFile(temporaryPath).catch(() => undefined);
        return false;
    }
}

/**
 * Refuses a catalog cache that another local user could have prepared or redirected.
 *
 * The cache holds a spec the CLI derives every command from, so a writable-by-others cache is as good as
 * control of the CLI's surface. Both the directory and each file leaf are rejected when they are links,
 * and real filesystem IO additionally rejects link ancestors beneath the cache home plus any directory
 * on the way down that this user does not own or that someone else can write.
 */
async function assertCatalogCachePathsSafe(io: CliIo, paths: RemoteCatalogCachePaths): Promise<void> {
    for (const candidate of [paths.directory, paths.artifactPath, paths.metadataPath]) {
        const state = await io.inspectPath(candidate);
        if (state.kind === 'symlink') throw new Error(`Modem catalog cache path is a symlink or junction: ${candidate}`);
    }
    if (!isProcessBackedCliIo(io)) return;
    await assertNoSymlinkOrJunctionAncestors(paths.artifactPath, { boundaryDirectory: paths.boundaryDirectory });
    await assertCatalogCacheDirectoriesSecure(paths);
}

/**
 * Rejects any directory from the cache home down to the catalog directory that another user controls.
 *
 * Checking only the leaf is not enough: a cache root or intermediate directory someone else can write
 * lets them replace a checked directory wholesale, which redirects every later read and write no matter
 * how strict the leaf's own mode is.
 */
async function assertCatalogCacheDirectoriesSecure(paths: RemoteCatalogCachePaths): Promise<void> {
    const currentUserId = process.getuid?.();
    // Windows has neither POSIX ownership nor meaningful permission bits here; the link checks stand alone.
    if (currentUserId === undefined) return;
    const boundary = path.resolve(paths.boundaryDirectory);
    let current = path.resolve(paths.directory);
    while (true) {
        const forbiddenModeBits =
            current === path.resolve(paths.directory) ? CATALOG_CACHE_FORBIDDEN_MODE_BITS : CATALOG_CACHE_ANCESTOR_FORBIDDEN_MODE_BITS;
        await assertCacheDirectorySecure(current, currentUserId, forbiddenModeBits);
        if (current === boundary) return;
        const parent = path.dirname(current);
        if (parent === current) return;
        current = parent;
    }
}

/** Rejects one existing directory owned by another user or carrying disqualifying permission bits. */
async function assertCacheDirectorySecure(directory: string, currentUserId: number, forbiddenModeBits: number): Promise<void> {
    let stats;
    try {
        stats = await lstat(directory);
    } catch {
        // A directory that does not exist yet is created below, mode 0700, by this user.
        return;
    }
    if (stats.uid !== currentUserId) throw new Error(`Modem catalog cache path is owned by another user: ${directory}`);
    if ((stats.mode & forbiddenModeBits) !== 0) {
        throw new Error(`Modem catalog cache path grants access beyond its owner: ${directory}`);
    }
}

/**
 * Resolves the catalog cache file locations inside the shared Modem cache root.
 *
 * The cache is only used under an explicit per-user cache home. `resolveModemCacheDirectory` otherwise
 * falls back to a predictable `<tmpdir>/modem-<uid>` path that another local user can pre-create, which
 * would let them serve the CLI a spec of their choosing; without `XDG_CACHE_HOME` or `HOME` the CLI
 * simply resolves the catalog over the network every run instead.
 */
function resolveCatalogCachePaths(io: CliIo): RemoteCatalogCachePaths | undefined {
    const boundaryDirectory = resolveCacheBoundaryDirectory(io);
    if (boundaryDirectory === undefined) return undefined;
    let cacheRoot: string;
    try {
        cacheRoot = resolveModemCacheDirectory(io);
    } catch {
        return undefined;
    }
    const directory = path.join(cacheRoot, 'catalog');
    return {
        boundaryDirectory,
        directory,
        artifactPath: path.join(directory, 'openapi.json'),
        metadataPath: path.join(directory, 'openapi.meta.json'),
    };
}

/** The user-owned directory the cache must live beneath, mirroring how the cache root is chosen. */
function resolveCacheBoundaryDirectory(io: CliIo): string | undefined {
    const xdgCacheHome = io.env.XDG_CACHE_HOME?.trim();
    if (xdgCacheHome && path.isAbsolute(xdgCacheHome)) return path.resolve(xdgCacheHome);
    const home = io.env.HOME?.trim();
    if (home && path.isAbsolute(home)) return path.resolve(home);
    return undefined;
}

/** The current time as an ISO timestamp, honoring an injected test clock. */
function nowIso(dependencies: RemoteCatalogDependencies): string {
    return new Date((dependencies.now ?? Date.now)()).toISOString();
}
