import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { cliProtocolValueSchema, type CliProtocolObject } from '../output/cli-output.ts';
import { startFakeModemHttpServer, type FakeModemHttpServer } from '../testing/fake-modem-http.ts';

const BUILT_CLI_PATH = path.resolve(import.meta.dirname, '../../dist/modem.js');
const COMMITTED_SPEC_PATH = path.resolve(import.meta.dirname, '../../openapi/openapi.json');

const envelopeSchema = z.object({
    ok: z.boolean(),
    data: cliProtocolValueSchema.optional(),
    error: z.object({ code: z.string(), message: z.string(), details: z.record(z.string(), cliProtocolValueSchema).optional() }).optional(),
    next_steps: z.array(z.object({ action: z.string(), argv: z.array(z.string()) })).optional(),
});

/** What one finished CLI process produced. */
export interface CliProcessResult {
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
    envelope(): z.infer<typeof envelopeSchema>;
    data(): CliProtocolObject;
}

/** A running CLI process a test can watch, feed and signal. */
export interface RunningCli {
    readonly child: ChildProcessWithoutNullStreams;
    /** Resolves once stderr has printed `text`; rejects if the process exits first. */
    stderrContains(text: string): Promise<void>;
    finished: Promise<CliProcessResult>;
}

/** How one CLI process is started. */
export interface CliProcessOptions {
    readonly stdin?: string;
    readonly env?: Record<string, string>;
    /**
     * Leave out the variables that point the CLI at the fake server, so only a stored profile can. Such a
     * process addresses production unless a profile says otherwise: start one only with a command known to
     * name a profile that points at the fake.
     */
    readonly withoutServerEnvironment?: boolean;
}

/** One isolated machine: a fake Modem on localhost, an empty HOME, and an empty project directory. */
export interface CliWorld {
    readonly server: FakeModemHttpServer;
    readonly home: string;
    readonly project: string;
    /** Starts `modem <argv>` and returns handles to the live process. */
    start(argv: readonly string[], options?: CliProcessOptions): RunningCli;
    /** Runs `modem <argv>` to completion. */
    run(argv: readonly string[], options?: CliProcessOptions): Promise<CliProcessResult>;
    close(): Promise<void>;
}

/** Creates a world whose CLI processes see nothing of the developer's machine: no HOME, no agent variables, no credentials. */
export async function createCliWorld(): Promise<CliWorld> {
    const server = await startFakeModemHttpServer();
    server.fake.openApiDocument = await readFile(COMMITTED_SPEC_PATH, 'utf8');
    // AuthKit sends the person to the deployment's own claim page.
    server.fake.claimPageOrigin = server.origin;
    const root = await mkdtemp(path.join(tmpdir(), 'modem-cli-e2e-'));
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    await mkdir(home);
    await mkdir(project);

    const start: CliWorld['start'] = (argv, options = {}) => {
        // A closed list: nothing from the developer's shell (tokens, agent markers, HOME) reaches the CLI.
        // Telemetry is off unless a test turns it on, so request logs hold only what each test is about.
        const base = { PATH: process.env.PATH ?? '', HOME: home, MODEM_TELEMETRY: '0' };
        const env = options.withoutServerEnvironment === true ? { ...base, ...options.env } : { ...base, ...server.env, ...options.env };
        const child = spawn(process.execPath, [BUILT_CLI_PATH, ...argv], {
            cwd: project,
            env,
            stdio: 'pipe',
        });
        let stdout = '';
        let stderr = '';
        const stderrWaiters: { text: string; resolve: () => void; reject: (cause: Error) => void }[] = [];
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
            for (const waiter of stderrWaiters.splice(0)) {
                if (stderr.includes(waiter.text)) waiter.resolve();
                else stderrWaiters.push(waiter);
            }
        });
        child.stdin.end(options.stdin ?? '');
        const finished = new Promise<CliProcessResult>((resolve, reject) => {
            child.on('error', reject);
            child.on('close', (exitCode, signal) => {
                for (const waiter of stderrWaiters.splice(0))
                    waiter.reject(new Error(`CLI exited before printing "${waiter.text}":\n${stderr}`));
                const envelope = (): z.infer<typeof envelopeSchema> => envelopeSchema.parse(JSON.parse(stdout));
                resolve({
                    exitCode,
                    signal,
                    stdout,
                    stderr,
                    envelope,
                    data: () => z.record(z.string(), cliProtocolValueSchema).parse(envelope().data),
                });
            });
        });
        return {
            child,
            finished,
            stderrContains: (text) =>
                stderr.includes(text)
                    ? Promise.resolve()
                    : new Promise<void>((resolve, reject) => {
                          stderrWaiters.push({ text, resolve, reject });
                      }),
        };
    };

    return {
        server,
        home,
        project,
        start,
        run: (argv, options) => start(argv, options).finished,
        close: async () => {
            await server.close();
            await rm(root, { recursive: true, force: true });
        },
    };
}
