import { z } from 'zod';
import { CliExit } from '../core/cli-errors.ts';
import { createAuthenticatedTestCliIo, createTestCliIo, TEST_CLI_API_KEY } from '../core/test-cli-io.ts';
import { MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES } from '../http/http-transport.ts';
import { writeCliFailure } from '../output/cli-output.ts';
import { createModemCliCommand } from '../program.ts';
import {
    MAX_RAW_API_RECOVERY_PATH_BYTES,
    MAX_RAW_API_RECOVERY_QUERY_ENTRIES,
    MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES,
} from '../request/raw-api-recovery.ts';
import { calculateRecoveryInputSha256 } from '../request/recovery-input.ts';
import { MAX_API_REQUEST_HEADER_ENTRIES } from '../request/request-headers.ts';

const apiDryRunPlanSchema = z
    .object({
        ok: z.literal(true),
        dry_run: z.literal(true),
        sent: z.boolean(),
        metadata: z.object({ command_spec_version: z.literal('2') }),
        request: z
            .object({
                method: z.string(),
                path_segment_count: z.number().int().nonnegative(),
                query_parameter_count: z.number().int().nonnegative(),
                header_count: z.number().int().nonnegative(),
                body: z
                    .object({
                        body_omitted: z.literal(true),
                        kind: z.enum(['json', 'form', 'text', 'other']),
                        byte_count: z.number().int().nonnegative(),
                        sha256: z.string().regex(/^[0-9a-f]{64}$/u),
                    })
                    .strict()
                    .optional(),
            })
            .strict(),
    })
    .strict();

interface CapturedApiRequest {
    url?: string;
    init?: RequestInit;
}

interface CapturedReplayRequest {
    url: string;
    headers: Headers;
    body?: BodyInit | null;
}

/** Requires a caught API command failure before tests inspect its structured recovery fields. */
function requireCliExit(cause: unknown): CliExit {
    if (!(cause instanceof CliExit)) throw new Error('Expected the API command to throw CliExit');
    return cause;
}

function getReplayArtifactPaths(io: ReturnType<typeof createTestCliIo>): string[] {
    return [...io.files.keys()].filter((filePath) => filePath.includes('/modem/replay/'));
}

/** Adds the production organization preflight without making each raw mutation test script it manually. */
function createApiTestCommand(dependencies: Parameters<typeof createModemCliCommand>[0]) {
    return createModemCliCommand({
        ...dependencies,
        fetchImplementation: async (input, init) => {
            if (String(input) === 'https://api.modem.dev/v1/whoami') {
                return Response.json({ organization: { id: 'org-test', name: 'Test', slug: 'test' } });
            }
            return dependencies.fetchImplementation(input, init);
        },
    });
}

describe('Modem API command', () => {
    it('assembles an authenticated request with query, body, and idempotency', async () => {
        const io = createAuthenticatedTestCliIo();
        let capturedRequest: CapturedApiRequest = {};
        const command = createApiTestCommand({
            io,
            fetchImplementation: async (input, init) => {
                capturedRequest = { url: String(input), init };
                return new Response('{"created":true}', { status: 201, headers: { 'Request-Id': 'req_test' } });
            },
        });

        await command.parseAsync(['node', 'modem', 'api', 'post', '/topics?source=cli', '-q', 'tag=one', '-d', '{"name":"topic"}']);

        expect(capturedRequest.url).toBe('https://api.modem.dev/v1/topics?source=cli&tag=one');
        expect(capturedRequest.init?.method).toBe('POST');
        expect(capturedRequest.init?.body).toBe('{"name":"topic"}');
        const headers = new Headers(capturedRequest.init?.headers);
        expect(headers.get('Authorization')).toBe(`Bearer ${TEST_CLI_API_KEY}`);
        expect(headers.get('Content-Type')).toBe('application/json');
        expect(headers.get('Idempotency-Key')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
        expect(io.stdout.join('')).toBe('{"created":true}\n');
        expect(JSON.parse(io.stdout.join(''))).not.toHaveProperty('protocol_version');
        expect(io.stderr).toEqual([]);
    });

    it('streams successful raw reads directly to a reserved output file and returns a digest receipt', async () => {
        const io = createAuthenticatedTestCliIo();
        const streamedBody = `raw-${TEST_CLI_API_KEY}-bytes`;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () =>
                new Response(streamedBody, {
                    headers: {
                        'Content-Type': `application/octet-stream; reflected=${TEST_CLI_API_KEY}`,
                        'Request-Id': `request-${TEST_CLI_API_KEY}`,
                    },
                }),
        });

        await command.parseAsync(['node', 'modem', 'api', 'GET', '/export', '--output-file', 'export.bin']);

        expect(io.files.get('/workspace/export.bin')).toBe(streamedBody);
        const receipt = JSON.parse(io.stdout.join(''));
        expect(receipt).toMatchObject({
            path: '/workspace/export.bin',
            format: 'raw',
            byte_count: Buffer.byteLength(streamedBody),
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        });
        expect(receipt).not.toHaveProperty('protocol_version');
        expect(receipt).not.toHaveProperty('next_steps');
        expect(io.stdout.join('')).not.toContain(TEST_CLI_API_KEY);
        expect(io.stderr).toEqual([]);
    });

    it('returns a resource whose id appears in the request path intact', async () => {
        const topicId = '3f2b1c9e-8a47-4d1e-9c55-0b6a7e2f4d10';
        const topic = { id: topicId, name: 'Slow exports', url: `https://app.modem.dev/topics/${topicId}` };
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json(topic),
        });

        await command.parseAsync(['node', 'modem', 'api', 'GET', `/topics/${topicId}`, '--json']);

        expect(JSON.parse(io.stdout.join(''))).toEqual(topic);
        expect(io.stderr).toEqual([]);
    });

    it('returns reflected query values intact even under a sensitive parameter name', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async (input) => Response.json({ matched: [...new URL(String(input)).searchParams.values()] }),
        });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'GET',
            '/topics',
            '--query',
            'search=quarterly-export-timeouts',
            '--query',
            'page_token=a',
            '--json',
        ]);

        expect(JSON.parse(io.stdout.join(''))).toEqual({ matched: ['quarterly-export-timeouts', 'a'] });
    });

    it('returns created records that echo request body values intact', async () => {
        const company = { domain: 'acme-industries.example', name: 'Acme Industries International' };
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ companies: [{ id: 'cmp_0', ...company }] }, { status: 201 }),
        });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/companies',
            '--data',
            JSON.stringify({ companies: [company] }),
            '--json',
        ]);

        expect(JSON.parse(io.stdout.join(''))).toEqual({ companies: [{ id: 'cmp_0', ...company }] });
        expect(io.stderr).toEqual([]);
    });

    it('preserves an HTTP failure body that echoes request values', async () => {
        const failureBody = JSON.stringify({ message: 'No company matches acme-industries.example' });
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => new Response(failureBody, { status: 404, headers: { 'Content-Type': 'application/json' } }),
        });

        await expect(command.parseAsync(['node', 'modem', 'api', 'GET', '/companies/acme-industries.example'])).rejects.toMatchObject({
            message: 'No company matches acme-industries.example',
            outputAlreadyWritten: true,
        } satisfies Partial<CliExit>);
        expect(io.stdoutBytes.map((bytes) => Buffer.from(bytes).toString())).toEqual([failureBody]);
    });

    it('sends a large body with a sensitive-named numeric field unchanged', async () => {
        const requestBody = JSON.stringify({
            token: 12345678,
            records: Array.from({ length: 10_001 }, () => false),
            description: 'long description '.repeat(4096),
        });
        const io = createAuthenticatedTestCliIo();
        let sentBody: unknown;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async (_input, init) => {
                sentBody = init?.body;
                return Response.json({ created: true });
            },
        });

        await command.parseAsync(['node', 'modem', 'api', 'POST', '/records', '--data', requestBody]);

        expect(sentBody).toBe(requestBody);
        expect(JSON.parse(io.stdout.join(''))).toEqual({ created: true });
    });

    it('redacts a reflected credential from successful terminal output', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ reflected_value: `Bearer ${TEST_CLI_API_KEY}` }),
        });

        await command.parseAsync(['node', 'modem', 'api', 'GET', '/reflect', '--json']);

        expect(JSON.parse(io.stdout.join(''))).toEqual({ reflected_value: 'Bearer [REDACTED]' });
        expect(io.stderr).toEqual([]);
    });

    it('redacts a reflected sensitive header value from successful terminal output', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async (_input, init) => Response.json({ reflected_value: new Headers(init?.headers).get('X-Api-Key') }),
        });

        await command.parseAsync(['node', 'modem', 'api', 'GET', '/reflect', '--header', 'X-Api-Key: caller-header-secret', '--json']);

        expect(JSON.parse(io.stdout.join(''))).toEqual({ reflected_value: '[REDACTED]' });
        expect(io.stderr).toEqual([]);
    });

    it('sends a sensitive header value too short to redact and leaves the response intact', async () => {
        const io = createAuthenticatedTestCliIo();
        let sentHeader: string | null = null;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async (_input, init) => {
                sentHeader = new Headers(init?.headers).get('X-Api-Key');
                return Response.json({ status: 'active' });
            },
        });

        await command.parseAsync(['node', 'modem', 'api', 'GET', '/status', '--header', 'X-Api-Key: a', '--json']);

        expect(sentHeader).toBe('a');
        expect(JSON.parse(io.stdout.join(''))).toEqual({ status: 'active' });
    });

    it('redacts a reflected credential-shaped custom request header from live API failures', async () => {
        const reflectedHeaderSecret = 'custom-"header\\reflection-secret';
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async (_input, init) => {
                const reflectedValue = new Headers(init?.headers).get('X-Api-Key');
                return Response.json(
                    {
                        code: 'HEADER_REJECTED',
                        message: `Rejected header ${reflectedValue}`,
                        data: { fieldErrors: { name: [`reflected ${reflectedValue}`] } },
                    },
                    { status: 400, headers: { 'Request-Id': `request-${reflectedValue}` } },
                );
            },
        });

        const error = await command
            .parseAsync(['node', 'modem', 'api', 'GET', '/reflect', '--header', `X-Api-Key: ${reflectedHeaderSecret}`, '--json'])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toMatchObject({
            message: 'Rejected header [REDACTED]',
            requestId: 'request-[REDACTED]',
            fieldIssues: [expect.objectContaining({ message: 'reflected [REDACTED]' })],
        });
        expect(io.stdoutBytes).toEqual([]);
        if (!(error instanceof CliExit)) throw new Error('Expected reflected-secret failure to be a CliExit');
        writeCliFailure(io, error, 'json');
        expect(io.stdout.join('')).not.toContain(reflectedHeaderSecret);
        expect(JSON.stringify(error)).not.toContain(reflectedHeaderSecret);
    });

    it('redacts a percent-encoded sensitive header reflection before emitting the safe envelope', async () => {
        const reflectedHeaderSecret = 'header/percent-secret';
        const encodedSecret = encodeURIComponent(reflectedHeaderSecret);
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ message: `Rejected ${encodedSecret}` }, { status: 400 }),
        });

        const error = await command
            .parseAsync(['node', 'modem', 'api', 'GET', '/reflect', '--header', `X-Api-Key: ${reflectedHeaderSecret}`])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        expect(error).toMatchObject({ message: 'Rejected [REDACTED]', outputAlreadyWritten: false });
        expect(io.stdoutBytes).toEqual([]);
        if (!(error instanceof CliExit)) throw new Error('Expected encoded-header failure to be a CliExit');
        writeCliFailure(io, error);
        expect(io.stdout.join('')).not.toContain(encodedSecret);
    });

    it('retains each repeated sensitive header value before Headers combines them', async () => {
        const firstSecret = 'first-header-secret';
        const secondSecret = 'second-header-secret';
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ message: `Rejected ${firstSecret}` }, { status: 400 }),
        });

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'api',
                'GET',
                '/reflect',
                '--header',
                `X-Api-Key: ${firstSecret}`,
                '--header',
                `X-Api-Key: ${secondSecret}`,
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        expect(error).toMatchObject({ message: 'Rejected [REDACTED]', outputAlreadyWritten: false });
        expect(io.stdoutBytes).toEqual([]);
    });

    it('preserves a raw API HTTP failure body byte-for-byte and suppresses the standard envelope', async () => {
        const rawFailureBody = Uint8Array.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d, 0x0a]);
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () =>
                new Response(rawFailureBody, {
                    status: 404,
                    headers: { 'Content-Type': 'text/plain; charset=windows-1252', 'Request-Id': 'req_raw_failure' },
                }),
        });

        await expect(command.parseAsync(['node', 'modem', 'api', 'GET', '/missing'])).rejects.toMatchObject({
            exitCode: 4,
            status: 404,
            requestId: 'req_raw_failure',
            outputAlreadyWritten: true,
        } satisfies Partial<CliExit>);
        expect(io.stdout).toEqual([]);
        expect(io.stdoutBytes).toHaveLength(1);
        expect(io.stdoutBytes[0]).toEqual(rawFailureBody);
        expect(io.stderr).toEqual([]);
    });

    it('makes raw HTTP failure controls inert for an interactive terminal', async () => {
        const io = createAuthenticatedTestCliIo({ stdoutIsTTY: true });
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => new Response('failure\u001B]52;c;payload\u0007', { status: 500 }),
        });

        await expect(command.parseAsync(['node', 'modem', 'api', 'GET', '/hostile'])).rejects.toMatchObject({
            outputAlreadyWritten: true,
        } satisfies Partial<CliExit>);
        expect(io.stdoutBytes).toEqual([]);
        expect(io.stdout.join('')).not.toContain('\u001B');
        expect(io.stdout.join('')).toContain('\\u001b]52');
    });

    it('fails closed when malformed JSON contains an escaped sensitive header value', async () => {
        const reflectedSecret = 'malformed-secret';
        const escapedSecret = [...reflectedSecret]
            .map((character) => `\\u${character.codePointAt(0)?.toString(16).padStart(4, '0')}`)
            .join('');
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () =>
                new Response(`{"message":"${escapedSecret}"`, {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' },
                }),
        });

        const error = await command
            .parseAsync(['node', 'modem', 'api', 'GET', '/malformed', '--header', `X-Api-Key: ${reflectedSecret}`])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        expect(error).toBeInstanceOf(CliExit);
        expect(io.stdoutBytes).toEqual([]);
        expect(io.stdout).toEqual([]);
    });

    it('fails closed when an HTTP error reflects lowercase percent escapes of a sensitive header value', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () =>
                new Response('Rejected header%2fvalue%2fsecret', {
                    status: 400,
                    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
                }),
        });

        await expect(
            command.parseAsync(['node', 'modem', 'api', 'GET', '/reflect', '--header', 'X-Api-Key: header/value/secret']),
        ).rejects.toMatchObject({ status: 400, outputAlreadyWritten: false } satisfies Partial<CliExit>);
        expect(io.stdoutBytes).toEqual([]);
        expect(io.stdout).toEqual([]);
    });

    it('does not mark an ambiguous non-idempotent mutation transport failure retryable', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                throw new Error('connection reset');
            },
        });

        const error = await command.parseAsync(['node', 'modem', 'api', 'POST', '/unsafe-retry', '--data', '{}', '--no-idempotency']).then(
            () => undefined,
            (cause: unknown) => cause,
        );
        if (!(error instanceof CliExit)) throw new Error('Expected non-idempotent transport failure to be a CliExit');
        writeCliFailure(io, error);
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({
            error: { code: 'CLI_NETWORK_REQUEST_FAILED', retryable: false },
        });
    });

    it('removes a partial raw output file when a streamed response crosses the 1 GiB cap', async () => {
        class ReportedOneGiBChunk extends Uint8Array {
            override get byteLength(): number {
                return MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES;
            }
        }

        const io = createAuthenticatedTestCliIo();
        const sourceChunks = [new Uint8Array([65]), new ReportedOneGiBChunk([66])];
        let cancelled = false;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () =>
                new Response(
                    new ReadableStream<Uint8Array>({
                        pull(controller) {
                            const chunk = sourceChunks.shift();
                            if (chunk !== undefined) controller.enqueue(chunk);
                        },
                        cancel() {
                            cancelled = true;
                        },
                    }),
                ),
        });

        await expect(
            command.parseAsync(['node', 'modem', 'api', 'GET', '/export', '--output-file', 'oversized.bin']),
        ).rejects.toMatchObject({
            code: 'CLI_HTTP_RESPONSE_TOO_LARGE',
            safeDetails: { maximum_body_bytes: MAX_HTTP_STREAMED_RESPONSE_BODY_BYTES },
        });
        expect(cancelled).toBe(true);
        expect(io.files.has('/workspace/oversized.bin')).toBe(false);
    });

    it('reads a JSON request body from stdin without a credential-input collision', async () => {
        const io = createAuthenticatedTestCliIo({ stdin: '{"name":"stdin topic"}' });
        let requestBody: BodyInit | null | undefined;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async (_input, init) => {
                requestBody = init?.body;
                return Response.json({ created: true }, { status: 201 });
            },
        });

        await command.parseAsync(['node', 'modem', 'api', 'POST', 'topics', '--data', '-']);

        expect(io.stdinReads.count).toBe(1);
        expect(requestBody).toBe('{"name":"stdin topic"}');
    });

    it('treats a truly empty successful response body as absent output, not a literal null', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => new Response(null, { status: 204 }),
        });

        await command.parseAsync(['node', 'modem', 'api', 'DELETE', '/topics/1']);

        expect(io.stdout.join('')).toBe('');
        expect(io.stderr).toEqual([]);
    });

    it('prints a shape-only dry-run plan without caller text, recovery artifacts, or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/topics/caller-path-text?embedded=caller-path-query-text',
            '--query',
            'caller-query-name=caller-query-text',
            '--header',
            'X-Caller-Header: caller-header-text',
            '--header',
            'Content-Type: application/vnd.caller-secret+json; profile=caller-content-type-text',
            '--idempotency-key',
            'caller-idempotency-key-text',
            '--data',
            '{"name":"caller-body-text"}',
            '--dry-run',
            '--format',
            'json',
        ]);

        const plan = apiDryRunPlanSchema.parse(JSON.parse(io.stdout.join('')));
        expect(fetchCalls).toBe(0);
        expect(plan.sent).toBe(false);
        expect(plan.request).toEqual({
            method: 'POST',
            path_segment_count: 2,
            query_parameter_count: 2,
            header_count: 2,
            body: {
                body_omitted: true,
                kind: 'json',
                byte_count: Buffer.byteLength('{"name":"caller-body-text"}'),
                sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
            },
        });
        expect([...io.files.keys()]).toEqual([]);
        const publicOutput = io.stdout.join('');
        for (const callerText of [
            'caller-path-text',
            'caller-path-query-text',
            'caller-query-name',
            'caller-query-text',
            'X-Caller-Header',
            'caller-header-text',
            'application/vnd.caller-secret+json',
            'caller-content-type-text',
            'caller-idempotency-key-text',
            'caller-body-text',
        ]) {
            expect(publicOutput).not.toContain(callerText);
        }
    });

    it.each([
        [
            'a read-method idempotency key',
            ['GET', '/topics', '--idempotency-key', 'caller-key'],
            'Idempotency controls are available only for write methods',
        ],
        [
            'an explicit key with disabled idempotency',
            ['POST', '/topics', '--idempotency-key', 'caller-key', '--no-idempotency'],
            '--idempotency-key cannot be combined with --no-idempotency',
        ],
        [
            'a malformed key',
            ['POST', '/topics', '--idempotency-key', 'caller\nkey'],
            'Idempotency key must be nonblank, contain only valid HTTP header bytes, and be at most 255 characters',
        ],
        [
            'a non-HTTP-byte key',
            ['POST', '/topics', '--idempotency-key', 'caller-💥'],
            'Idempotency key must be nonblank, contain only valid HTTP header bytes, and be at most 255 characters',
        ],
    ])('rejects %s during dry-run before credential or network access', async (_case, arguments_, expectedMessage) => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await expect(command.parseAsync(['node', 'modem', 'api', ...arguments_, '--dry-run', '--json'])).rejects.toThrow(expectedMessage);
        expect(fetchCalls).toBe(0);
        expect(io.files.size).toBe(0);
    });

    it('preserves canonical header-limit errors during dry-run', async () => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });
        const headerArguments = Array.from({ length: MAX_API_REQUEST_HEADER_ENTRIES + 1 }, () => ['--header', 'X-Test: value']).flat();

        await expect(
            command.parseAsync(['node', 'modem', 'api', 'POST', '/topics', ...headerArguments, '--dry-run', '--json']),
        ).rejects.toMatchObject({
            code: 'CLI_REQUEST_HEADERS_TOO_MANY',
            exitCode: 3,
        });
        expect(io.files.size).toBe(0);
    });

    it.each([
        ['dry run', 'application/json', true],
        ['dry run', 'application/vnd.modem+json; profile=test', true],
        ['live request', 'application/json', false],
        ['live request', 'application/vnd.modem+json; profile=test', false],
    ])('rejects malformed declared JSON during a %s for %s', async (_case, contentType, dryRun) => {
        const io = dryRun ? createTestCliIo() : createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics',
                '--header',
                `Content-Type: ${contentType}`,
                '--data',
                '{broken',
                ...(dryRun ? ['--dry-run'] : []),
                '--json',
            ]),
        ).rejects.toThrow('Request body must be valid JSON for the selected Content-Type');
        expect(fetchCalls).toBe(0);
        expect(getReplayArtifactPaths(io)).toEqual([]);
    });

    it.each([
        ['dry run', true],
        ['live request', false],
    ])('rejects repeated Content-Type during a %s', async (_case, dryRun) => {
        const io = dryRun ? createTestCliIo() : createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics',
                '--header',
                'Content-Type: application/json',
                '--header',
                'Content-Type: text/plain',
                '--data',
                '{broken',
                ...(dryRun ? ['--dry-run'] : []),
            ]),
        ).rejects.toMatchObject({ code: 'CLI_REQUEST_CONTENT_TYPE_INVALID', exitCode: 3 });
        expect(fetchCalls).toBe(0);
        expect(getReplayArtifactPaths(io)).toEqual([]);
    });

    it.each([
        ['dry run', true],
        ['live request', false],
    ])('rejects --data-sha256 without --data during a %s', async (_case, dryRun) => {
        const io = dryRun ? createTestCliIo() : createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics/1',
                '--data-sha256',
                'a'.repeat(64),
                ...(dryRun ? ['--dry-run'] : []),
                '--json',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_API_DATA_REQUIRED', exitCode: 3 });
        expect(fetchCalls).toBe(0);
        expect(getReplayArtifactPaths(io)).toEqual([]);
    });

    it.each([
        ['path bytes', ['POST', `/${'a'.repeat(MAX_RAW_API_RECOVERY_PATH_BYTES)}`]],
        [
            'query cardinality',
            ['POST', '/topics', ...Array.from({ length: MAX_RAW_API_RECOVERY_QUERY_ENTRIES + 1 }, () => ['--query', 'x=y']).flat()],
        ],
        ['query entry bytes', ['POST', '/topics', '--query', `q=${'a'.repeat(MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES)}`]],
        [
            'cumulative query bytes',
            [
                'POST',
                '/topics',
                ...Array.from({ length: 9 }, () => ['--query', `q=${'a'.repeat(MAX_RAW_API_RECOVERY_QUERY_ENTRY_BYTES - 2)}`]).flat(),
            ],
        ],
    ])('rejects raw API %s beyond replay bounds before credential or network access', async (_case, arguments_) => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });

        await expect(command.parseAsync(['node', 'modem', 'api', ...arguments_, '--dry-run', '--json'])).rejects.toMatchObject({
            code: 'CLI_API_REQUEST_BOUNDS_EXCEEDED',
            exitCode: 3,
        });
        expect(fetchCalls).toBe(0);
        expect(io.files.size).toBe(0);
    });

    it('omits executable recovery and artifacts for an unkeyed mutation dry run', async () => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });
        const queryArguments = Array.from({ length: MAX_RAW_API_RECOVERY_QUERY_ENTRIES + 1 }, () => ['--query', 'x=y']).flat();

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/topics',
            '--data',
            '{"name":"topic"}',
            ...queryArguments,
            '--no-idempotency',
            '--dry-run',
            '--json',
        ]);

        const plan = apiDryRunPlanSchema.parse(JSON.parse(io.stdout.join('')));
        expect(plan.request).toMatchObject({ query_parameter_count: MAX_RAW_API_RECOVERY_QUERY_ENTRIES + 1, header_count: 1 });
        expect(plan.request.body).toMatchObject({
            body_omitted: true,
            kind: 'json',
            byte_count: Buffer.byteLength('{"name":"topic"}'),
        });
        expect([...io.files.keys()]).toEqual([]);
    });

    it('does not expose an explicit organization binding through raw dry-run output', async () => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/topics',
            '--data',
            '{}',
            '--expected-org-id',
            'org-reviewed',
            '--dry-run',
            '--json',
        ]);

        apiDryRunPlanSchema.parse(JSON.parse(io.stdout.join('')));
        expect(io.stdout.join('')).not.toContain('org-reviewed');
        expect([...io.files.keys()]).toEqual([]);
    });

    it('keeps ordinary request options out of raw dry-run output', async () => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'GET',
            '/topics',
            '--query',
            'limit=10',
            '--header',
            'X-Trace-Id: abc123',
            '--dry-run',
            '--format',
            'json',
        ]);

        apiDryRunPlanSchema.parse(JSON.parse(io.stdout.join('')));
        expect(io.stdout.join('')).not.toContain('limit=10');
        expect(io.stdout.join('')).not.toContain('X-Trace-Id: abc123');
        expect([...io.files.keys()]).toEqual([]);
    });

    it('keeps raw dry-run receipts on stdout when --output-file is present', async () => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'api', 'GET', '/topics', '--dry-run', '--output-file', 'dry.json', '--json']);

        apiDryRunPlanSchema.parse(JSON.parse(io.stdout.join('')));
        expect(io.files.has('/workspace/dry.json')).toBe(false);
    });

    it('represents schema-less JSON dry-run bodies only by exact-byte digest metadata', async () => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/connections',
            '--data',
            '{"name":"topic","password":"body-secret","signed_url":"https://example.test/?key=unrecognized-secret","large":9007199254740993}',
            '--dry-run',
            '--format',
            'json',
        ]);

        const plan = apiDryRunPlanSchema.parse(JSON.parse(io.stdout.join('')));
        expect(plan.request.body).toMatchObject({
            body_omitted: true,
            kind: 'json',
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        });
        expect([...io.files.keys()]).toEqual([]);
        for (const secret of ['body-secret', 'unrecognized-secret', '9007199254740992', '9007199254740993']) {
            expect(io.stdout.join('')).not.toContain(secret);
        }
    });

    it('omits a node-exhausting JSON dry-run body instead of rendering a partially faithful request', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return new Response();
            },
        });
        const requestMarker = 'dry-run-request-byte-marker';
        const requestSecret = 'dry-run-request-secret';
        const rawBody = JSON.stringify({
            records: Array.from({ length: 2_500 }, (_, index) => ({
                id: index,
                name: index === 0 ? requestMarker : `record-${index}`,
                active: true,
                note: 'plain',
            })),
            password: requestSecret,
        });

        await command.parseAsync(['node', 'modem', 'api', 'POST', '/topics/import', '--data', rawBody, '--dry-run', '--json']);

        const output = io.stdout.join('');
        const plan = apiDryRunPlanSchema.parse(JSON.parse(output));
        expect(fetchCalls).toBe(0);
        expect(plan.request.body).toMatchObject({
            body_omitted: true,
            kind: 'json',
            byte_count: Buffer.byteLength(rawBody),
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        });
        expect(output).not.toContain('[TRUNCATED]');
        expect(output).not.toContain(requestMarker);
        expect(output).not.toContain(requestSecret);
    });

    it('keeps ordinary body literals and file references out of dry-run output', async () => {
        const io = createTestCliIo({ files: { 'topic.json': '{"name":"topic","secret":"file-secret"}' } });
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync(['node', 'modem', 'api', 'POST', '/topics', '--data', '{"name":"topic"}', '--dry-run', '--json']);
        apiDryRunPlanSchema.parse(JSON.parse(io.stdout.join('')));
        expect(io.stdout.join('')).not.toContain('{"name":"topic"}');

        io.stdout.length = 0;
        await command.parseAsync(['node', 'modem', 'api', 'POST', '/topics', '--data', '@topic.json', '--dry-run', '--json']);
        const filePlan = apiDryRunPlanSchema.parse(JSON.parse(io.stdout.join('')));
        expect(io.stdout.join('')).not.toContain('@topic.json');
        expect(filePlan.request.body).toMatchObject({ body_omitted: true, kind: 'json' });
        expect(io.stdout.join('')).not.toContain('file-secret');
        expect([...io.files.keys()]).toEqual(['/workspace/topic.json']);
    });

    it('executes an ambiguous-failure retry argv with the exact private query, header, body, and idempotency key', async () => {
        const io = createAuthenticatedTestCliIo();
        const capturedRequests: CapturedReplayRequest[] = [];
        let endpointCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async (input, init) => {
                endpointCalls += 1;
                if (endpointCalls === 1) throw new Error('socket closed after upload');
                const capturedRequest: CapturedReplayRequest = {
                    url: String(input),
                    headers: new Headers(init?.headers),
                };
                if (init?.body !== undefined) capturedRequest.body = init.body;
                capturedRequests.push(capturedRequest);
                return Response.json({ created: true }, { status: 201 });
            },
        });

        const initialError = await command
            .parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics?signature=path-secret',
                '--query',
                'access_token=query-secret',
                '--header',
                'X-Api-Key: header-secret',
                '--idempotency-key',
                'idempotency-key-secret',
                '--data',
                '{"signed_url":"https://example.test/?token=body-secret"}',
                '--json',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        const replayArgv = requireCliExit(initialError).nextStep?.argv ?? [];
        expect(replayArgv).toContain('--consume-replay');
        expect(getReplayArtifactPaths(io)).toHaveLength(2);
        for (const secret of ['path-secret', 'query-secret', 'header-secret', 'body-secret']) {
            expect(JSON.stringify(requireCliExit(initialError).nextStep)).not.toContain(secret);
        }

        io.stdout.length = 0;
        await command.parseAsync(['node', ...replayArgv]);

        expect(capturedRequests).toHaveLength(1);
        expect(capturedRequests[0]?.url).toBe('https://api.modem.dev/v1/topics?signature=path-secret&access_token=query-secret');
        expect(capturedRequests[0]?.headers.get('X-Api-Key')).toBe('header-secret');
        expect(capturedRequests[0]?.headers.get('Idempotency-Key')).toBe('idempotency-key-secret');
        expect(capturedRequests[0]?.body).toBe('{"signed_url":"https://example.test/?token=body-secret"}');
        expect(getReplayArtifactPaths(io)).toEqual([]);
    });

    it('does not delete a caller-owned replay manifest inside the Modem cache without explicit consumption', async () => {
        const rawManifest = JSON.stringify({
            version: 1,
            method: 'GET',
            path: '/topics',
            query: ['limit=1'],
            headers: [],
            automatic_idempotency: true,
        });
        const manifestPath = '/home/test/.cache/modem/replay/caller-owned-replay.json';
        const io = createAuthenticatedTestCliIo({ files: { [manifestPath]: rawManifest } });
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ data: [] }),
        });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'GET',
            '/',
            '--replay-file',
            manifestPath,
            '--replay-sha256',
            calculateRecoveryInputSha256(rawManifest),
            '--json',
        ]);

        expect(JSON.parse(io.stdout.join(''))).toEqual({ data: [] });
        expect(io.files.get(manifestPath)).toBe(rawManifest);
    });

    it('preserves generated mutation replay artifacts when replayed without explicit consumption', async () => {
        const io = createAuthenticatedTestCliIo();
        let endpointCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                endpointCalls += 1;
                if (endpointCalls === 1) throw new Error('socket closed');
                return Response.json({ created: true }, { status: 201 });
            },
        });

        const initialError = await command
            .parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics',
                '--data',
                '{"name":"caller-owned"}',
                '--idempotency-key',
                'caller-owned-replay-key',
                '--json',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        const executeStep = requireCliExit(initialError).nextStep;
        if (executeStep === undefined) throw new Error('Expected a generated POST retry step');
        const replayArtifactPaths = getReplayArtifactPaths(io);
        expect(replayArtifactPaths).toHaveLength(2);

        io.stdout.length = 0;
        await command.parseAsync(['node', ...executeStep.argv.filter((argument) => argument !== '--consume-replay')]);

        for (const artifactPath of replayArtifactPaths) expect(io.files.has(artifactPath)).toBe(true);
    });

    it('does not add replay consumption to retries of caller-managed mutation manifests', async () => {
        const rawManifest = JSON.stringify({
            version: 1,
            method: 'POST',
            path: '/topics',
            query: [],
            headers: ['Content-Type: application/json'],
            body: '{"name":"caller-managed"}',
            idempotency_key: 'caller-managed-replay-key',
            automatic_idempotency: true,
        });
        const manifestPath = '/workspace/caller-managed-replay.json';
        const io = createAuthenticatedTestCliIo({ files: { [manifestPath]: rawManifest } });
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                throw new Error('socket closed');
            },
        });

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/',
                '--replay-file',
                manifestPath,
                '--replay-sha256',
                calculateRecoveryInputSha256(rawManifest),
                '--json',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        const retryArgv = requireCliExit(error).nextStep?.argv ?? [];
        expect(retryArgv).not.toContain('--consume-replay');
        expect(io.files.get(manifestPath)).toBe(rawManifest);
    });

    it('does not create hidden recovery artifacts for a successful caller-managed version-1 mutation replay', async () => {
        const rawManifest = JSON.stringify({
            version: 1,
            method: 'POST',
            path: '/topics',
            query: [],
            headers: ['Content-Type: application/json'],
            body: '{"name":"caller-managed-v1"}',
            idempotency_key: 'caller-managed-v1-key',
            automatic_idempotency: true,
        });
        const manifestPath = '/workspace/caller-managed-v1.json';
        const io = createAuthenticatedTestCliIo({ files: { [manifestPath]: rawManifest } });
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ created: true }, { status: 201 }),
        });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/',
            '--replay-file',
            manifestPath,
            '--replay-sha256',
            calculateRecoveryInputSha256(rawManifest),
            '--json',
        ]);

        expect(io.files.get(manifestPath)).toBe(rawManifest);
        expect(getReplayArtifactPaths(io)).toEqual([]);
    });

    it('rejects an automatic mutation replay without its persisted idempotency key before authentication or network access', async () => {
        const rawManifest = JSON.stringify({
            version: 1,
            method: 'POST',
            path: '/topics',
            query: [],
            headers: ['Content-Type: application/json'],
            body: '{"name":"unsafe-retry"}',
            automatic_idempotency: true,
        });
        const manifestPath = '/workspace/unkeyed-automatic-mutation.json';
        const io = createTestCliIo({ files: { [manifestPath]: rawManifest } });
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return Response.json({ created: true }, { status: 201 });
            },
        });

        await expect(
            command.parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/',
                '--replay-file',
                manifestPath,
                '--replay-sha256',
                calculateRecoveryInputSha256(rawManifest),
                '--json',
            ]),
        ).rejects.toMatchObject({ code: 'CLI_API_REPLAY_IDEMPOTENCY_KEY_REQUIRED' });
        expect(fetchCalls).toBe(0);
    });

    it('does not consume an explicitly consumed replay manifest outside the Modem cache', async () => {
        const rawManifest = JSON.stringify({
            version: 1,
            method: 'GET',
            path: '/topics',
            query: [],
            headers: [],
            automatic_idempotency: true,
        });
        const manifestPath = '/workspace/caller-owned-replay.json';
        const io = createAuthenticatedTestCliIo({ files: { [manifestPath]: rawManifest } });
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ data: [] }),
        });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'GET',
            '/',
            '--replay-file',
            manifestPath,
            '--replay-sha256',
            calculateRecoveryInputSha256(rawManifest),
            '--consume-replay',
            '--json',
        ]);

        expect(io.files.get(manifestPath)).toBe(rawManifest);
    });

    it('retains generated replay artifacts when the replay request fails', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                throw new Error('socket closed');
            },
        });

        const initialError = await command
            .parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics',
                '--data',
                '{"name":"retry-me"}',
                '--idempotency-key',
                'request-failure-replay-key',
                '--json',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        const executeStep = requireCliExit(initialError).nextStep;
        if (executeStep === undefined) throw new Error('Expected a generated POST retry step');
        expect(executeStep.argv).toContain('--consume-replay');
        const replayArtifactPaths = getReplayArtifactPaths(io);
        expect(replayArtifactPaths).toHaveLength(2);

        await expect(command.parseAsync(['node', ...executeStep.argv])).rejects.toMatchObject({ code: 'CLI_NETWORK_REQUEST_FAILED' });
        for (const artifactPath of replayArtifactPaths) expect(io.files.has(artifactPath)).toBe(true);
    });

    it('retains generated replay artifacts when response output fails', async () => {
        const baseIo = createAuthenticatedTestCliIo();
        const io = {
            ...baseIo,
            writeFile: async (filePath: string, contents: string, options?: { mode?: number }) => {
                if (filePath.endsWith('result.json')) throw new Error('disk failed');
                await baseIo.writeFile(filePath, contents, options);
            },
        };
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ data: [] }),
        });

        const outputError = await command
            .parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics',
                '--data',
                '{"name":"output-retry"}',
                '--idempotency-key',
                'output-failure-replay-key',
                '--output-file',
                'result.json',
                '--json',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );
        const executeStep = requireCliExit(outputError).nextStep;
        if (executeStep === undefined) throw new Error('Expected a generated POST replay step');
        expect(executeStep.argv).toContain('--consume-replay');
        const replayArtifactPaths = [...baseIo.files.keys()].filter((filePath) => filePath.includes('/modem/replay/'));
        expect(replayArtifactPaths).toHaveLength(2);

        expect(outputError).toMatchObject({ code: 'CLI_OUTPUT_WRITE_FAILED' });
        for (const artifactPath of replayArtifactPaths) expect(baseIo.files.has(artifactPath)).toBe(true);
    });

    it('rejects replay consumption without a replay file before authentication or network access', async () => {
        const io = createTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return Response.json({ data: [] });
            },
        });

        await expect(command.parseAsync(['node', 'modem', 'api', 'GET', '/topics', '--consume-replay'])).rejects.toMatchObject({
            code: 'CLI_API_REPLAY_FILE_REQUIRED',
        });
        expect(fetchCalls).toBe(0);
    });

    it('represents an opaque dry-run body only by metadata and digest', async () => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/upload',
            '--header',
            'Content-Type: text/plain',
            '--data',
            'opaque-secret',
            '--dry-run',
            '--json',
        ]);

        const output = io.stdout.join('');
        const plan = apiDryRunPlanSchema.parse(JSON.parse(output));
        expect(plan.request.body).toMatchObject({ body_omitted: true, kind: 'text', byte_count: 13 });
        expect(output).not.toContain('opaque-secret');
    });

    it.each([
        ['application/problem+json; profile=caller-json-profile', '{}', 'json'],
        ['application/x-www-form-urlencoded; caller=form-secret', 'name=value', 'form'],
        ['text/x-caller-secret; charset=utf-8', 'plain text', 'text'],
        ['application/x-caller-secret; profile=opaque', 'opaque bytes', 'other'],
    ] as const)('classifies caller Content-Type %s into a finite body kind without echoing it', async (contentType, body, expectedKind) => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });

        await command.parseAsync([
            'node',
            'modem',
            'api',
            'POST',
            '/content-type-test',
            '--header',
            `Content-Type: ${contentType}`,
            '--data',
            body,
            '--dry-run',
            '--json',
        ]);

        const output = io.stdout.join('');
        const plan = apiDryRunPlanSchema.parse(JSON.parse(output));
        expect(plan.request.body?.kind).toBe(expectedKind);
        expect(output).not.toContain(contentType);
        expect(output).not.toContain(contentType.split(';', 1)[0]);
    });

    it('preserves one idempotency key and private replay argv after an ambiguous raw mutation failure', async () => {
        const io = createAuthenticatedTestCliIo();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                throw new Error('socket closed');
            },
        });

        const error = await command
            .parseAsync(['node', 'modem', 'api', 'POST', '/topics', '--data', '{"token":"body-secret"}', '--json'])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toMatchObject({
            code: 'CLI_NETWORK_REQUEST_FAILED',
            idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/u),
            safeDetails: expect.objectContaining({ request_outcome: 'unknown' }),
            nextStep: expect.objectContaining({ action: 'retry_request' }),
        });
        const cliError = requireCliExit(error);
        expect(JSON.stringify(cliError.nextStep)).not.toContain('body-secret');
        expect(cliError.nextStep?.argv).toEqual(
            expect.arrayContaining(['--replay-file', expect.any(String), '--expected-org-id', 'org-test']),
        );
        expect(cliError.nextStep?.argv).toContain('--consume-replay');
    });

    it.each([500, 429])('does not create recovery or retry actions for an unkeyed raw mutation returning %i', async (status) => {
        const requestBody = '{"name":"unkeyed topic"}';
        const io = createAuthenticatedTestCliIo();
        const originalFilePaths = [...io.files.keys()].sort();
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () =>
                Response.json(
                    { message: 'request failed', reflected: TEST_CLI_API_KEY },
                    {
                        status,
                        headers: status === 429 ? { 'Retry-After': '3' } : undefined,
                    },
                ),
        });

        const error = await command
            .parseAsync(['node', 'modem', 'api', 'POST', '/topics', '--data', requestBody, '--no-idempotency', '--json'])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toMatchObject({ status, retryable: undefined, nextStep: undefined, outputAlreadyWritten: false });
        const cliError = requireCliExit(error);
        expect(cliError.idempotencyKey).toBeUndefined();
        writeCliFailure(io, cliError, 'json');
        expect(JSON.parse(io.stdout.join(''))).toMatchObject({ error: { retryable: false } });
        expect([...io.files.keys()].sort()).toEqual(originalFilePaths);
    });

    it('refuses a raw mutation before sending when a recovery step names another organization', async () => {
        const io = createAuthenticatedTestCliIo();
        let mutationCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                mutationCalls += 1;
                return Response.json({ created: true });
            },
        });

        await expect(
            command.parseAsync(['node', 'modem', 'api', 'POST', '/topics', '--data', '{}', '--expected-org-id', 'org-other']),
        ).rejects.toMatchObject({ code: 'CLI_ORGANIZATION_MISMATCH' });
        expect(mutationCalls).toBe(0);
    });

    it('reports an applied raw mutation with the same private replay step when output writing fails', async () => {
        const baseIo = createAuthenticatedTestCliIo();
        const io = {
            ...baseIo,
            writeFile: async (filePath: string, contents: string, options?: { mode?: number }) => {
                if (filePath.endsWith('result.json')) throw new Error('disk failed');
                await baseIo.writeFile(filePath, contents, options);
            },
        };
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ created: true }, { status: 201 }),
        });

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics',
                '--data',
                '{"token":"body-secret"}',
                '--idempotency-key',
                'raw-retry-1',
                '--output-file',
                'result.json',
                '--json',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toMatchObject({
            code: 'CLI_OUTPUT_WRITE_FAILED',
            idempotencyKey: 'raw-retry-1',
            safeDetails: expect.objectContaining({ request_outcome: 'applied', request_status: 201 }),
            nextStep: expect.objectContaining({ action: 'replay_request' }),
        });
        const cliError = requireCliExit(error);
        const appliedReplayArgv = cliError.nextStep?.argv ?? [];
        expect(appliedReplayArgv).toContain('--consume-replay');
        expect(appliedReplayArgv).not.toContain('--output-file');
        expect(appliedReplayArgv).not.toContain('result.json');
        expect(JSON.stringify(cliError.nextStep)).not.toContain('body-secret');
    });

    it('does not create recovery or replay actions after unkeyed mutation output failure', async () => {
        const baseIo = createAuthenticatedTestCliIo();
        const originalFilePaths = [...baseIo.files.keys()].sort();
        const io = {
            ...baseIo,
            writeFile: async (filePath: string, contents: string, options?: { mode?: number }) => {
                if (filePath.endsWith('result.json')) throw new Error('disk failed');
                await baseIo.writeFile(filePath, contents, options);
            },
        };
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => Response.json({ created: true }, { status: 201 }),
        });

        const error = await command
            .parseAsync([
                'node',
                'modem',
                'api',
                'POST',
                '/topics',
                '--data',
                '{}',
                '--no-idempotency',
                '--output-file',
                'result.json',
                '--json',
            ])
            .then(
                () => undefined,
                (cause: unknown) => cause,
            );

        expect(error).toMatchObject({
            code: 'CLI_OUTPUT_WRITE_FAILED',
            safeDetails: expect.objectContaining({ request_outcome: 'applied', request_status: 201 }),
            nextStep: undefined,
        });
        expect(requireCliExit(error).idempotencyKey).toBeUndefined();
        expect([...io.files.keys()].sort()).toEqual(originalFilePaths);
    });

    it('rejects misleading JSONL output before fetching', async () => {
        const io = createAuthenticatedTestCliIo();
        let fetchCalls = 0;
        const command = createApiTestCommand({
            io,
            fetchImplementation: async () => {
                fetchCalls += 1;
                return Response.json([{ id: '1' }]);
            },
        });

        await expect(command.parseAsync(['node', 'modem', 'api', 'GET', '/topics', '--format', 'jsonl'])).rejects.toMatchObject({
            code: 'CLI_JSONL_REQUIRES_RECORDS',
        } satisfies Partial<CliExit>);
        expect(fetchCalls).toBe(0);
    });

    it('advertises only the raw API formats that execution accepts', async () => {
        const io = createTestCliIo();
        const command = createApiTestCommand({ io, fetchImplementation: async () => new Response() });

        await expect(command.parseAsync(['node', 'modem', 'api', '--help'])).rejects.toMatchObject({ exitCode: 0 });

        expect(io.stdout.join('')).toContain('--format <format>');
        expect(io.stdout.join('')).toContain('json or pretty');
        expect(io.stdout.join('')).not.toContain('json, pretty, or jsonl');
        expect(io.stdout.join('')).not.toContain('--base-url');
        expect(io.stdout.join('')).not.toContain('--api-key-file');
    });
});
