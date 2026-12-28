import { z } from 'zod';
import {
    createTestClock,
    TEST_AUTHKIT_ENDPOINTS,
    TEST_AUTHKIT_ISSUER,
    TEST_CLOCK_START_MS,
    TEST_LOGIN_EMAIL,
    type TestCliClock,
} from '../auth/test-person-session.ts';
import { runModemCli } from '../cli.ts';
import { CliInterrupted } from '../core/interruption.ts';
import { createTestCliIo, TEST_CLI_CREDENTIAL_PATH, TEST_CLI_HOME, type TestCliIo } from '../core/test-cli-io.ts';
import { cliProtocolValueSchema, type CliProtocolObject, type CliProtocolValue } from '../output/cli-output.ts';
import { FakeModem } from './fake-modem.ts';

/** Production origins: what the CLI addresses when no override is set, and what test sign-ins are bound to. */
const ORIGINS = { app_origin: 'https://app.modem.dev', api_origin: 'https://api.modem.dev', mcp_origin: 'https://mcp.modem.dev' };

const envelopeSchema = z.object({
    ok: z.boolean(),
    data: cliProtocolValueSchema.optional(),
    error: z
        .object({
            code: z.string(),
            message: z.string(),
            retryable: z.boolean().optional(),
            details: z.record(z.string(), cliProtocolValueSchema).optional(),
        })
        .optional(),
    meta: z.record(z.string(), cliProtocolValueSchema).optional(),
    next_steps: z.array(z.object({ action: z.string(), argv: z.array(z.string()) })).optional(),
});

/** What one in-process invocation produced. */
export interface CliRunResult {
    readonly exitCode: number;
    /** What reached stdout, decoded; `stdoutBytes` holds what a raw response wrote, undecoded. */
    readonly stdout: string;
    readonly stdoutBytes: Buffer;
    readonly stderr: string;
    /** Parses stdout as the JSON envelope; fails the test when it is not one. */
    envelope(): z.infer<typeof envelopeSchema>;
    /** The envelope's `data` as an object, for field assertions. */
    data(): CliProtocolObject;
}

/** A whole CLI wired to a fake Modem, an in-memory filesystem and a clock that never really sleeps. */
export interface CliHarness {
    readonly fake: FakeModem;
    readonly clock: TestCliClock;
    readonly io: TestCliIo;
    /** Runs `modem <argv>` in-process and returns only what this invocation wrote. */
    run(...argv: string[]): Promise<CliRunResult>;
    /** The stored credential file, parsed, or undefined when signed out. */
    storedCredential(): CliProtocolValue | undefined;
}

/** How the harness starts. */
export interface CliHarnessOptions {
    /** Start with a stored person sign-in (default true), for the membership with this slug (default the first). */
    readonly signedIn?: boolean;
    readonly organization?: string;
    readonly io?: Parameters<typeof createTestCliIo>[0];
    /** Leave onboarding telemetry on. Off by default so a test's request log holds only what the test is about. */
    readonly telemetry?: boolean;
}

/** Builds a harness; by default a person is signed in to the fake's first organization. */
export function createCliHarness(options: CliHarnessOptions = {}): CliHarness {
    const fake = new FakeModem();
    const clock = createTestClock(TEST_CLOCK_START_MS);
    fake.now = () => clock.now();
    fake.authkitIssuer = TEST_AUTHKIT_ISSUER;
    let files = { ...options.io?.files };
    if (options.signedIn !== false) {
        const workosOrganizationId = fake.workosOrganizationIdOf(options.organization ?? 'acme');
        const identity = fake.issueIdentity(workosOrganizationId);
        files = {
            ...files,
            [TEST_CLI_CREDENTIAL_PATH]: JSON.stringify({
                person: {
                    ...ORIGINS,
                    authkit: TEST_AUTHKIT_ENDPOINTS,
                    email: TEST_LOGIN_EMAIL,
                    assertion: identity.assertion,
                    refresh_token: identity.refreshToken,
                    workos_organization_id: workosOrganizationId,
                },
            }),
        };
    }
    const telemetryEnvironment = options.telemetry === true ? {} : { MODEM_TELEMETRY: '0' };
    const io = createTestCliIo({ ...options.io, env: { HOME: TEST_CLI_HOME, ...telemetryEnvironment, ...options.io?.env }, files });
    return {
        fake,
        clock,
        io,
        storedCredential: () => {
            const text = io.files.get(TEST_CLI_CREDENTIAL_PATH);
            return text === undefined ? undefined : cliProtocolValueSchema.parse(JSON.parse(text));
        },
        run: async (...argv) => {
            const stdoutStart = io.stdout.length;
            const stdoutBytesStart = io.stdoutBytes.length;
            const stderrStart = io.stderr.length;
            // As `src/index.ts` does for the process: a signal aborts the run it arrives in.
            const interruption = new AbortController();
            const stopListening = io.onInterrupt((signal) => interruption.abort(new CliInterrupted(signal)));
            const exitCode = await runModemCli(argv, { io, fetchImplementation: fake.fetch, clock, signal: interruption.signal });
            stopListening();
            const stdoutBytes = Buffer.concat(io.stdoutBytes.slice(stdoutBytesStart));
            const stdout = io.stdout.slice(stdoutStart).join('') + stdoutBytes.toString('utf8');
            const envelope = (): z.infer<typeof envelopeSchema> => envelopeSchema.parse(JSON.parse(stdout));
            return {
                exitCode,
                stdout,
                stdoutBytes,
                stderr: io.stderr.slice(stderrStart).join(''),
                envelope,
                data: () => z.record(z.string(), cliProtocolValueSchema).parse(envelope().data),
            };
        },
    };
}
