/**
 * The HTTP transport's public shapes, kept apart from the transport itself.
 *
 * `cli-dependencies.ts` and `cli-output.ts` need only these two types, but the transport module
 * pulls in Zod, the error taxonomy, and the UTF-8 bounding helpers. Splitting the shapes out keeps
 * the dependency-injection seam and the output layer free of the implementation, and lets each
 * layer of the CLI typecheck on its own. `http-transport.ts` re-exports both, so callers that also
 * use `sendApiRequest` / `classifyApiResponse` keep a single import site.
 */

import type { DecodedJsonValue } from '../safety/secret-redaction.ts';

/** Fetch-compatible function injected into the pure HTTP transport. */
export type CliFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * A session's `fetch`, which authenticates each request it sends.
 *
 * `onAuthenticating` is called with true when the session starts obtaining a credential, before the request is
 * sent and again once a 401 refuses it, and with false as the request is sent. While it is true the server has
 * applied nothing: the request is unsent, or was rejected.
 */
export type CliSessionFetch = (
    input: string | URL | Request,
    init?: RequestInit,
    onAuthenticating?: (authenticating: boolean) => void,
) => Promise<Response>;

/** Raw and safely parsed HTTP response returned without throwing for status codes. */
export interface CliHttpResponse {
    readonly status: number;
    readonly headers: Headers;
    /** Original buffered response bytes, present for transport-created non-streaming responses. */
    readonly rawBytes?: Uint8Array;
    readonly rawText: string;
    /** The decoded body when it was declared as JSON and is; otherwise undefined. */
    readonly parsedBody: DecodedJsonValue | undefined;
}
