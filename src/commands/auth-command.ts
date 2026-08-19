import { Command } from 'commander';
import { z } from 'zod';
import { MODEM_PRODUCTION_API_URL, MODEM_PRODUCTION_DASHBOARD_URL, RedactedCredential } from '../auth/cli-config.ts';
import { deleteStoredCredential, resolveCredentialFilePath, writeStoredCredential } from '../auth/credential-store.ts';
import type { CliCommandDependencies } from '../core/cli-dependencies.ts';
import { CliExit, type CliNextStep } from '../core/cli-errors.ts';
import type { CliIo } from '../core/cli-io.ts';
import { classifyApiResponse, sendApiRequest } from '../http/http-transport.ts';
import { applyJsonFormatAlias, parseCliOutputFormat, writeJsonPayload, type CliOutputFormat } from '../output/cli-output.ts';
import { createApiRequestHeaders } from '../request/request-headers.ts';
import { renderTerminalSafeText } from '../safety/terminal-safe-text.ts';

/** A browser handler that has not returned this quickly is wedged; the printed URL covers the user. */
const BROWSER_OPEN_TIMEOUT_MS = 5_000;
/** Production dashboard page where an interactive CLI login creates its API key. */
const CLI_LOGIN_URL = new URL('/org/settings/api-keys?create=cli', MODEM_PRODUCTION_DASHBOARD_URL).toString();
/** Production dashboard page where a user can revoke API keys after logging out locally. */
const API_KEYS_REVOKE_URL = new URL('/org/settings/api-keys', MODEM_PRODUCTION_DASHBOARD_URL).toString();
/** Fixed production identity endpoint used to reject a pasted key before it reaches disk. */
const WHOAMI_URL = new URL('whoami', MODEM_PRODUCTION_API_URL).toString();

/** `GET /v1/whoami` — the non-secret identity echo the CLI verifies a credential against. */
const whoamiResponseSchema = z.object({
    organization: z.object({ id: z.string(), name: z.string(), slug: z.string() }),
});

interface AuthLoginOptions {
    readonly open: boolean;
    readonly format?: CliOutputFormat;
}

interface AuthLogoutOptions {
    readonly format?: CliOutputFormat;
}

/** Registers interactive file-backed login and local-only logout commands. */
export function registerAuthCommands(program: Command, dependencies: CliCommandDependencies): void {
    const authCommand = program.command('auth').description('Manage the stored Modem credential');
    authCommand.action(() => authCommand.outputHelp());

    authCommand
        .command('login')
        .description('Create an API key in the dashboard, then verify and store it')
        .option('--no-open', 'print the login URL instead of opening a browser')
        .option('--format <format>', 'json or pretty', parseCliOutputFormat)
        .option('--json', 'alias for --format json')
        .hook('preAction', applyAuthOutputFormat)
        .action(async (options: AuthLoginOptions) => {
            await executeAuthLogin(options, dependencies);
        });

    authCommand
        .command('logout')
        .description('Delete the locally stored Modem credential')
        .option('--format <format>', 'json or pretty', parseCliOutputFormat)
        .option('--json', 'alias for --format json')
        .hook('preAction', applyAuthOutputFormat)
        .action(async (options: AuthLogoutOptions) => {
            await executeAuthLogout(options, dependencies);
        });
}

/** Applies auth output aliases and rejects the record-stream format these commands cannot emit. */
function applyAuthOutputFormat(actionCommand: Command): void {
    if (actionCommand.getOptionValue('format') === 'jsonl') {
        throw new CliExit('Auth commands do not emit JSONL', 3, {
            code: 'CLI_JSONL_REQUIRES_RECORDS',
        });
    }
    applyJsonFormatAlias(actionCommand);
}

/** Opens the key-creation page, collects one masked paste, verifies it, then atomically replaces the stored credential. */
async function executeAuthLogin(options: AuthLoginOptions, dependencies: CliCommandDependencies): Promise<void> {
    const { io } = dependencies;
    const retryLoginStep = createRetryLoginStep(options);
    if (!io.stdinIsTTY) {
        throw new CliExit('`modem auth login` needs an interactive terminal', 3, {
            code: 'CLI_LOGIN_NOT_INTERACTIVE',
        });
    }
    const credentialPath = resolveCredentialFilePath(io);

    await announceLoginUrl(io, options.open);
    const apiKey = (await io.promptSecret('Paste your Modem API key: ')).trim();
    if (!apiKey) {
        throw new CliExit('No API key was entered; nothing was stored', 3, {
            code: 'CLI_LOGIN_NO_KEY',
            nextSteps: [retryLoginStep],
        });
    }

    const identity = await verifyPastedCredential(apiKey, retryLoginStep, dependencies);
    await writeStoredCredential(io, apiKey);
    writeLoginResult(io, {
        credentialPath,
        identity,
        format: options.format,
    });
}

/** Opens the fixed production login page unless `--no-open` asks for a printable URL only. */
async function announceLoginUrl(io: CliIo, open: boolean): Promise<void> {
    if (!open) {
        io.writeStderr(`Visit this URL to create a Modem API key:\n${CLI_LOGIN_URL}\n`);
        return;
    }
    const opened = await openInBrowser(io, CLI_LOGIN_URL);
    io.writeStderr(
        opened
            ? `Opening ${CLI_LOGIN_URL} in your browser.\nIf it did not open, visit that URL.\n`
            : `Could not open a browser. Visit this URL to create a Modem API key:\n${CLI_LOGIN_URL}\n`,
    );
}

/** Verifies a pasted credential against the fixed production `GET /v1/whoami`; failures never expose or persist it. */
async function verifyPastedCredential(
    apiKey: string,
    retryLoginStep: CliNextStep,
    dependencies: CliCommandDependencies,
): Promise<z.infer<typeof whoamiResponseSchema>> {
    const credential = new RedactedCredential(apiKey);
    const response = classifyApiResponse(
        await sendApiRequest(dependencies.fetchImplementation, new URL(WHOAMI_URL), {
            method: 'GET',
            headers: createApiRequestHeaders([], credential),
        }),
        {
            secrets: [apiKey],
            nextSteps: [retryLoginStep],
        },
    );

    const parsed = whoamiResponseSchema.safeParse(response.parsedBody);
    if (!parsed.success) {
        throw new CliExit('The Modem API returned an unrecognized identity response; nothing was stored', 1, {
            code: 'CLI_LOGIN_VERIFY_UNEXPECTED_RESPONSE',
            nextSteps: [retryLoginStep],
        });
    }
    return parsed.data;
}

/** Preserves noninteractive and output behavior when suggesting a login retry. */
function createRetryLoginStep(options: AuthLoginOptions): CliNextStep {
    return {
        action: 'retry_login',
        argv: [
            'modem',
            'auth',
            'login',
            ...(options.open ? [] : ['--no-open']),
            ...(options.format === undefined ? [] : ['--format', options.format]),
        ],
    };
}

/** Reports the verified organization and credential path without rendering the API key. */
function writeLoginResult(
    io: CliIo,
    result: {
        credentialPath: string;
        identity: z.infer<typeof whoamiResponseSchema>;
        format?: CliOutputFormat;
    },
): void {
    const payload = {
        ok: true,
        organization: result.identity.organization,
        credential_path: result.credentialPath,
        next_steps: [{ action: 'verify_identity', argv: ['modem', 'whoami', '--json'] }],
    };

    if (result.format !== undefined) {
        writeJsonPayload(io, payload, result.format);
        return;
    }

    const organizationName = renderTerminalSafeText(result.identity.organization.name);
    const organizationSlug = renderTerminalSafeText(result.identity.organization.slug);
    io.writeStderr(`Logged in to ${organizationName} (${organizationSlug}).\n`);
    io.writeStderr(
        `Credential stored at ${result.credentialPath} with permissions 0600. Any process running as your user can read that file.\n`,
    );
}

/** Deletes only the local credential file and always points revocation at the production dashboard. */
async function executeAuthLogout(options: AuthLogoutOptions, dependencies: CliCommandDependencies): Promise<void> {
    const { io } = dependencies;
    const removed = await deleteStoredCredential(io);
    const payload = {
        ok: true,
        removed,
        revoke_url: API_KEYS_REVOKE_URL,
        next_steps: [{ action: 'authenticate', argv: ['modem', 'auth', 'login'] }],
    };

    if (options.format !== undefined) {
        writeJsonPayload(io, payload, options.format);
        return;
    }
    io.writeStderr(
        removed
            ? `Removed the stored Modem credential.\nThe key keeps working until you revoke it at ${API_KEYS_REVOKE_URL}\n`
            : `No stored Modem credential to remove.\nRevoke server-side keys at ${API_KEYS_REVOKE_URL}\n`,
    );
}

/** Opens a URL with the platform's default handler. Returns false when no handler is available. */
async function openInBrowser(io: CliIo, url: string): Promise<boolean> {
    const opener =
        io.platform === 'darwin'
            ? { command: 'open', args: [url] }
            : io.platform === 'win32'
              ? { command: 'cmd', args: ['/c', 'start', '', url] }
              : { command: 'xdg-open', args: [url] };
    const result = await io.runCommand(opener.command, opener.args, { timeoutMs: BROWSER_OPEN_TIMEOUT_MS });
    return result.code === 0;
}
