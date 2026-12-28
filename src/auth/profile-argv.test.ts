import { describe, expect, it } from 'vitest';
import { createTestCliIo } from '../core/test-cli-io.ts';
import { createArgvPinner, needsProfilePin, pinProfileArgv, pinProfileInPayload, pinProfileInProse } from './profile-argv.ts';
import { setActiveProfile, type ActiveProfile } from './profile-context.ts';

const BY_FLAG: ActiveProfile = { name: 'staging', selectedBy: 'flag' };
const BY_ENVIRONMENT: ActiveProfile = { name: 'staging', selectedBy: 'environment' };
const BY_CONFIG: ActiveProfile = { name: 'staging', selectedBy: 'config' };
const BY_DEFAULT: ActiveProfile = { name: 'default', selectedBy: 'default' };
const RESUME = ['modem', 'auth', 'login', '--resume'];
const PINNED_RESUME = ['modem', '--profile', 'staging', 'auth', 'login', '--resume'];

describe('pinning a printed command to the active profile', () => {
    it.each([
        ['--profile', BY_FLAG],
        ['MODEM_PROFILE', BY_ENVIRONMENT],
    ])('inserts the profile right after `modem` when it was selected by %s', (_source, profile) => {
        expect(needsProfilePin(profile)).toBe(true);
        expect(pinProfileArgv(RESUME, profile)).toEqual(PINNED_RESUME);
    });

    it.each([
        ['`modem profile use`', BY_CONFIG],
        ['nothing (the default profile)', BY_DEFAULT],
    ])('adds nothing when the profile was selected by %s, because a bare command resolves the same way', (_source, profile) => {
        expect(needsProfilePin(profile)).toBe(false);
        expect(pinProfileArgv(RESUME, profile)).toBe(RESUME);
    });

    it.each([
        ['as two arguments', ['modem', '--profile', 'other', 'auth', 'logout']],
        ['as one argument', ['modem', '--profile=other', 'auth', 'logout']],
        ['after the subcommand', ['modem', 'auth', 'logout', '--profile', 'other']],
    ])('leaves a command that already names a profile %s', (_label, argv) => {
        expect(pinProfileArgv(argv, BY_FLAG)).toBe(argv);
    });

    it("leaves another program's command alone", () => {
        const claude = ['claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', 'modem', 'https://mcp.modem.dev/mcp'];

        expect(pinProfileArgv(claude, BY_FLAG)).toBe(claude);
        expect(pinProfileArgv([], BY_FLAG)).toEqual([]);
    });

    it('binds to the invocation through its IO', () => {
        const io = createTestCliIo();
        setActiveProfile(io, BY_ENVIRONMENT);

        expect(createArgvPinner(io)(RESUME)).toEqual(PINNED_RESUME);
        expect(createArgvPinner(createTestCliIo())(RESUME)).toBe(RESUME);
    });
});

describe('pinning every command in a result payload', () => {
    it('rewrites `argv` and `*_argv` arrays at any depth and nothing else', () => {
        const payload = {
            status: 'pending',
            resume_argv: RESUME,
            ran_argv: [['claude', 'mcp', 'add', 'modem']],
            organizations: [
                { slug: 'acme', use_argv: ['modem', 'org', 'switch', 'acme'] },
                { slug: 'sso', use_argv: undefined },
            ],
            next_steps: [
                { step: 'sign_in', argv: ['modem', 'auth', 'login'] },
                { step: 'open', url: 'https://app.modem.dev' },
            ],
            // Not commands: a list that merely starts with the word, and an argv-named value of another shape.
            words: ['modem', 'is', 'a', 'product'],
            weird_argv: ['modem', 7],
            text_argv: 'modem status',
            count: 2,
            nothing: null,
        };

        expect(pinProfileInPayload(payload, BY_FLAG)).toEqual({
            status: 'pending',
            resume_argv: PINNED_RESUME,
            ran_argv: [['claude', 'mcp', 'add', 'modem']],
            organizations: [{ slug: 'acme', use_argv: ['modem', '--profile', 'staging', 'org', 'switch', 'acme'] }, { slug: 'sso' }],
            next_steps: [
                { step: 'sign_in', argv: ['modem', '--profile', 'staging', 'auth', 'login'] },
                { step: 'open', url: 'https://app.modem.dev' },
            ],
            words: ['modem', 'is', 'a', 'product'],
            weird_argv: ['modem', 7],
            text_argv: 'modem status',
            count: 2,
            nothing: null,
        });
    });

    it('returns the very same payload when no pin is needed', () => {
        const payload = { resume_argv: RESUME };

        expect(pinProfileInPayload(payload, BY_CONFIG)).toBe(payload);
        expect(pinProfileInPayload(payload, BY_DEFAULT)).toBe(payload);
        expect(pinProfileInPayload(undefined, BY_FLAG)).toBeUndefined();
    });

    it('is idempotent', () => {
        const once = pinProfileInPayload({ resume_argv: RESUME }, BY_FLAG);

        expect(pinProfileInPayload(once, BY_FLAG)).toEqual({ resume_argv: PINNED_RESUME });
    });
});

describe('pinning commands in prose this CLI wrote', () => {
    it('pins a command in backticks and one that starts a line, and leaves other mentions alone', () => {
        const prose = [
            'No Modem credential is stored; run `modem auth login`',
            'Examples:',
            '  modem ask "What changed?"',
            '\tmodem status --json',
            'Usage: modem auth login [options]',
            'The modem CLI talks to Modem; `modem` alone prints help.',
        ].join('\n');

        expect(pinProfileInProse(prose, BY_FLAG)).toBe(
            [
                'No Modem credential is stored; run `modem --profile staging auth login`',
                'Examples:',
                '  modem --profile staging ask "What changed?"',
                '\tmodem --profile staging status --json',
                'Usage: modem auth login [options]',
                'The modem CLI talks to Modem; `modem` alone prints help.',
            ].join('\n'),
        );
    });

    it('leaves a command that already names a profile, and all prose when no pin is needed', () => {
        const pinned = 'resume it with `modem --profile other auth login --resume`\n  modem --profile=other status';

        expect(pinProfileInProse(pinned, BY_FLAG)).toBe(pinned);
        expect(pinProfileInProse('run `modem auth login`', BY_CONFIG)).toBe('run `modem auth login`');
        expect(pinProfileInProse('run `modem auth login`', BY_DEFAULT)).toBe('run `modem auth login`');
    });
});
