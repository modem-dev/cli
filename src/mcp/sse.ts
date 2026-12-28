/** One Server-Sent Event: its `event` name (default `message`) and its joined `data` lines. */
export interface ServerSentEvent {
    readonly event: string;
    readonly data: string;
    readonly id?: string;
}

/** Raised when an event stream grows past the byte budget its reader was given. */
export class ServerSentEventLimitError extends Error {
    constructor(maximumBytes: number) {
        super(`Event stream exceeded ${maximumBytes} bytes`);
        this.name = 'ServerSentEventLimitError';
    }
}

/**
 * Parses a `text/event-stream` body into events as they arrive (WHATWG HTML, "server-sent events").
 *
 * Lines end with LF, CR, or CRLF; a blank line dispatches the event; `:` lines are comments (servers send
 * them as keep-alives); a leading BOM is ignored. An event with no `data` field is not dispatched. Reading
 * stops with {@link ServerSentEventLimitError} once more than `maximumBytes` have been received, so a
 * misbehaving server cannot grow the CLI's memory without bound.
 */
export async function* readServerSentEvents(
    body: ReadableStream<Uint8Array>,
    maximumBytes: number,
): AsyncGenerator<ServerSentEvent, void, undefined> {
    const decoder = new TextDecoder('utf-8');
    const reader = body.getReader();
    let buffer = '';
    let receivedBytes = 0;
    let dataLines: string[] = [];
    let eventName = '';
    let eventId: string | undefined;
    let atStreamStart = true;

    const dispatch = (): ServerSentEvent | undefined => {
        const event = dataLines.length === 0 ? undefined : { event: eventName === '' ? 'message' : eventName, data: dataLines.join('\n') };
        dataLines = [];
        eventName = '';
        if (event === undefined) return undefined;
        return eventId === undefined ? event : { ...event, id: eventId };
    };
    const acceptLine = (line: string): ServerSentEvent | undefined => {
        if (line === '') return dispatch();
        if (line.startsWith(':')) return undefined;
        const separator = line.indexOf(':');
        const field = separator === -1 ? line : line.slice(0, separator);
        let value = separator === -1 ? '' : line.slice(separator + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'data') dataLines.push(value);
        else if (field === 'event') eventName = value;
        else if (field === 'id' && !value.includes('\0')) eventId = value;
        return undefined;
    };

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            receivedBytes += value.byteLength;
            if (receivedBytes > maximumBytes) throw new ServerSentEventLimitError(maximumBytes);
            buffer += decoder.decode(value, { stream: true });
            if (atStreamStart && buffer.length > 0) {
                if (buffer.startsWith('﻿')) buffer = buffer.slice(1);
                atStreamStart = false;
            }
            while (true) {
                const lineEnd = buffer.search(/[\r\n]/u);
                if (lineEnd === -1) break;
                // A CR at the very end of the buffer may be the first half of a CRLF still in flight.
                if (buffer[lineEnd] === '\r' && lineEnd === buffer.length - 1) break;
                const line = buffer.slice(0, lineEnd);
                buffer = buffer.slice(lineEnd + (buffer[lineEnd] === '\r' && buffer[lineEnd + 1] === '\n' ? 2 : 1));
                const event = acceptLine(line);
                if (event !== undefined) yield event;
            }
        }
        // The stream ended: a lone trailing CR is a complete line ending after all.
        if (buffer.endsWith('\r')) {
            const event = acceptLine(buffer.slice(0, -1));
            if (event !== undefined) yield event;
        }
        // An event that was never terminated by a blank line is incomplete and is discarded, as the standard requires.
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}
