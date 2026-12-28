import { readServerSentEvents, ServerSentEventLimitError, type ServerSentEvent } from './sse.ts';

/** A body delivered in exactly the given chunks, so tests control where the network splits the bytes. */
function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        },
    });
}

async function collect(chunks: readonly string[], maximumBytes = 1_000_000): Promise<ServerSentEvent[]> {
    const events: ServerSentEvent[] = [];
    for await (const event of readServerSentEvents(streamOf(chunks), maximumBytes)) events.push(event);
    return events;
}

describe('readServerSentEvents', () => {
    it('dispatches an event per blank line with the default event name', async () => {
        expect(await collect(['data: one\n\ndata: two\n\n'])).toEqual([
            { event: 'message', data: 'one' },
            { event: 'message', data: 'two' },
        ]);
    });

    it('joins multiple data lines with a newline and carries event and id', async () => {
        expect(await collect(['event: progress\nid: 7\ndata: a\ndata: b\n\n'])).toEqual([{ event: 'progress', id: '7', data: 'a\nb' }]);
    });

    it('ignores comment keep-alives, unknown fields, and events without data', async () => {
        expect(await collect([': keep-alive\n\nretry: 5000\nevent: empty\n\n: ping\ndata: real\n\n'])).toEqual([
            { event: 'message', data: 'real' },
        ]);
    });

    it('accepts CR, LF and CRLF line endings, including a CRLF split across chunks', async () => {
        expect(await collect(['data: crlf\r', '\n\r\ndata: cr\r\rdata: lf\n\n'])).toEqual([
            { event: 'message', data: 'crlf' },
            { event: 'message', data: 'cr' },
            { event: 'message', data: 'lf' },
        ]);
    });

    it('reassembles an event and a multi-byte character split across chunks', async () => {
        const bytes = new TextEncoder().encode('data: café\n\n');
        const split = bytes.indexOf(0xc3) + 1;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(bytes.slice(0, split));
                controller.enqueue(bytes.slice(split));
                controller.close();
            },
        });
        const events: ServerSentEvent[] = [];
        for await (const event of readServerSentEvents(body, 1_000)) events.push(event);
        expect(events).toEqual([{ event: 'message', data: 'café' }]);
    });

    it('strips one leading BOM and only one leading space after the colon', async () => {
        expect(await collect(['﻿data:  two spaces\ndata:none\n\n'])).toEqual([{ event: 'message', data: ' two spaces\nnone' }]);
    });

    it('discards an event the stream ended in the middle of', async () => {
        expect(await collect(['data: complete\n\ndata: cut off'])).toEqual([{ event: 'message', data: 'complete' }]);
    });

    it('stops with a limit error once the stream outgrows its byte budget', async () => {
        await expect(collect(['data: 0123456789\n\n', 'data: 0123456789\n\n'], 20)).rejects.toBeInstanceOf(ServerSentEventLimitError);
    });
});
