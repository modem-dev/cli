import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { cliProtocolValueSchema, type CliProtocolObject } from '../output/cli-output.ts';

const BUILT_CLI_PATH = path.resolve(import.meta.dirname, '../../dist/modem.js');
/** Long enough for a real CLI to start and give up on a server that answers 404. */
const TOOL_TIMEOUT_MS = 120_000;

const envelopeSchema = z.object({
    ok: z.boolean(),
    data: z.record(z.string(), cliProtocolValueSchema).nullable().optional(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
});

/** What one finished process produced. */
export interface ToolResult {
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
    /** stdout and stderr together, for a tool that splits a message between them. */
    readonly output: string;
}

/** One throwaway machine: an empty HOME, an empty project directory, and a local stand-in for the MCP server. */
export interface HostWorld {
    readonly home: string;
    readonly project: string;
    /** The URL `modem mcp install` registers: a local server that answers 404 to everything. */
    readonly mcpUrl: string;
    /** Another local URL, for an entry that points somewhere else. */
    readonly otherUrl: string;
    /** `METHOD path` of every request the local server received. */
    readonly requests: string[];
    /** Runs a real host CLI in the throwaway HOME and project. */
    tool(binary: string, args: readonly string[]): Promise<ToolResult>;
    /** Runs the built `modem` with `--json` and returns its `data`; fails the test when the command fails. */
    modem(...args: string[]): Promise<CliProtocolObject>;
    /** Runs the built `modem` with `--json` and returns the raw result, for a command expected to fail. */
    modemResult(...args: string[]): Promise<ToolResult & { readonly errorCode: string | undefined }>;
    close(): Promise<void>;
}

/**
 * Refuses a HOME that is not under the operating system's temporary directory.
 *
 * Every process this suite starts gets its HOME from here, and the real tools write their configuration
 * under HOME. This check is what makes it impossible for the suite to touch a person's real configuration.
 */
export function assertThrowawayHome(home: string): void {
    const temporaryRoot = realpathSync(tmpdir());
    const resolved = realpathSync(home);
    if (!resolved.startsWith(`${temporaryRoot}${path.sep}`)) {
        throw new Error(`Refusing to run host conformance tests: HOME ${resolved} is not under ${temporaryRoot}`);
    }
}

/** A closed environment for every child process: nothing of the developer's shell but PATH. */
function createEnvironment(home: string, extra: Record<string, string> = {}) {
    assertThrowawayHome(home);
    return { PATH: process.env.PATH ?? '', HOME: home, ...extra };
}

/** The first line of `<binary> --version`, or undefined when the binary is not on PATH or does not run. */
export function detectToolVersion(binary: string): string | undefined {
    const home = mkdtempSync(path.join(tmpdir(), 'modem-cli-hosts-probe-'));
    try {
        const result = spawnSync(binary, ['--version'], { env: createEnvironment(home), encoding: 'utf8', timeout: 30_000 });
        if (result.error !== undefined || result.status !== 0) return undefined;
        return result.stdout.trim().split('\n')[0];
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}

function runProcess(command: string, args: readonly string[], cwd: string, env: Record<string, string>): Promise<ToolResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: TOOL_TIMEOUT_MS });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
            resolve({ code, stdout, stderr, output: `${stdout}\n${stderr}` });
        });
    });
}

/** Creates a world under the OS temporary directory, with its local server listening. */
export async function createHostWorld(): Promise<HostWorld> {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'modem-cli-hosts-')));
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    mkdirSync(home);
    mkdirSync(project);
    assertThrowawayHome(home);

    const requests: string[] = [];
    const server = createServer((request, response) => {
        requests.push(`${request.method ?? ''} ${request.url ?? ''}`);
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{"error":"Not Found"}');
    });
    await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
    });
    // SAFETY: a server listening on a TCP port reports its address as an AddressInfo, never a pipe name.
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    const mcpUrl = `${origin}/mcp`;
    // The CLI is pointed at the local server for every origin, so no command here can reach a real Modem.
    const modemEnvironment = { MODEM_TELEMETRY: '0', MODEM_APP_URL: origin, MODEM_API_URL: `${origin}/v1`, MODEM_MCP_URL: mcpUrl };

    const modemResult: HostWorld['modemResult'] = async (...args) => {
        const result = await runProcess(
            process.execPath,
            [BUILT_CLI_PATH, ...args, '--json'],
            project,
            createEnvironment(home, modemEnvironment),
        );
        const envelope = envelopeSchema.safeParse(JSON.parse(result.stdout === '' ? 'null' : result.stdout));
        return { ...result, errorCode: envelope.data?.error?.code };
    };

    return {
        home,
        project,
        mcpUrl,
        otherUrl: `${origin}/other`,
        requests,
        tool: (binary, args) => runProcess(binary, args, project, createEnvironment(home)),
        modemResult,
        modem: async (...args) => {
            const result = await modemResult(...args);
            if (result.code !== 0) throw new Error(`modem ${args.join(' ')} exited ${result.code}:\n${result.output}`);
            return envelopeSchema.parse(JSON.parse(result.stdout)).data ?? {};
        },
        close: async () => {
            await new Promise<void>((resolve) => {
                server.close(() => {
                    resolve();
                });
                server.closeAllConnections();
            });
            rmSync(root, { recursive: true, force: true });
        },
    };
}
