/**
 * The HTTP transport's public shapes, kept apart from the transport itself.
 *
 * `cli-dependencies.ts` and `cli-output.ts` need only these two types, but the transport module
 * pulls in Zod, the error taxonomy, and the UTF-8 bounding helpers. Splitting the shapes out keeps
 * the dependency-injection seam and the output layer free of the implementation, and lets each
 * layer of the CLI typecheck on its own. `http-transport.ts` re-exports both, so callers that also
 * use `sendApiRequest` / `classifyApiResponse` keep a single import site.
 */

/** Fetch-compatible function injected into the pure HTTP transport. */
export type CliFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Raw and safely parsed HTTP response returned without throwing for status codes. */
export interface CliHttpResponse {
    readonly status: number;
    readonly headers: Headers;
    /** Original buffered response bytes, present for transport-created non-streaming responses. */
    readonly rawBytes?: Uint8Array;
    readonly rawText: string;
    readonly parsedBody: unknown;
}
