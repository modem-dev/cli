import { mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProcessCliIo } from './cli-output.ts';

/** The permission bits, or undefined on Windows, which has none. */
async function modeOf(file: string): Promise<number | undefined> {
    return process.platform === 'win32' ? undefined : (await stat(file)).mode & 0o777;
}

// The one IO implementation production uses, against a real directory: the in-memory IO every other test uses
// can only be trusted as far as this one behaves the way it is imitated.
describe('process-backed IO on a real filesystem', () => {
    const io = createProcessCliIo(() => undefined);
    let root = '';

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'modem-process-io-'));
    });
    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    it('creates an exclusive file once, private, and never replaces what is there', async () => {
        const file = path.join(root, 'lock');

        expect(await io.createExclusiveFile(file, 'first', { mode: 0o600 })).toBe(true);
        expect(await io.createExclusiveFile(file, 'second', { mode: 0o600 })).toBe(false);

        expect(await readFile(file, 'utf8')).toBe('first');
        expect(await modeOf(file)).toBe(process.platform === 'win32' ? undefined : 0o600);
        await expect(io.createExclusiveFile(path.join(root, 'missing', 'lock'), 'x')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('does not create through a dangling link', async () => {
        await symlink(path.join(root, 'elsewhere'), path.join(root, 'lock'));

        expect(await io.createExclusiveFile(path.join(root, 'lock'), 'x')).toBe(false);
        expect(await io.inspectPath(path.join(root, 'elsewhere'))).toEqual({ kind: 'missing' });
    });

    it('makes a private directory, tightens an existing one, and refuses a linked one', async () => {
        const directory = path.join(root, 'private');
        await mkdir(directory, { mode: 0o755 });
        await io.mkdir(directory, { mode: 0o700 });
        expect(await modeOf(directory)).toBe(process.platform === 'win32' ? undefined : 0o700);

        await symlink(directory, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
        await expect(io.mkdir(path.join(root, 'linked'), { mode: 0o700 })).rejects.toThrow('symlink or junction');

        await io.writeFile(path.join(root, 'file'), 'x');
        await expect(io.mkdir(path.join(root, 'file', 'below'), { mode: 0o700 })).rejects.toMatchObject({ code: 'ENOTDIR' });
    });

    it('tells a directory, a file, a link and nothing apart, and fails when it cannot tell', async () => {
        const file = path.join(root, 'file');
        await io.writeFile(file, 'x', { mode: 0o600 });
        await symlink(file, path.join(root, 'link'));

        expect(await io.inspectPath(root)).toEqual({ kind: 'directory' });
        expect(await io.inspectPath(file)).toEqual({ kind: 'other', mode: (await stat(file)).mode & 0o777 });
        expect(await io.inspectPath(path.join(root, 'link'))).toEqual({ kind: 'symlink', target: file });
        expect(await io.inspectPath(path.join(root, 'nothing'))).toEqual({ kind: 'missing' });
        await expect(io.inspectPath(path.join(file, 'below'))).rejects.toMatchObject({ code: 'ENOTDIR' });
    });

    it('lists, renames and removes, and treats removing what is gone as done', async () => {
        await io.writeFile(path.join(root, 'a.tmp'), 'new');
        await io.writeFile(path.join(root, 'a'), 'old');
        await io.renameFile(path.join(root, 'a.tmp'), path.join(root, 'a'));

        expect(await io.listDirectory(root)).toEqual(['a']);
        expect(await io.readFile(path.join(root, 'a'))).toBe('new');
        await io.removeFile(path.join(root, 'a'));
        await io.removeFile(path.join(root, 'a'));
        await io.removeDirectoryLink(path.join(root, 'a'));
        expect(await io.listDirectory(root)).toEqual([]);
        await io.removeDirectory(root);
        expect(await io.listDirectory(root)).toBeUndefined();
    });

    it('refuses to remove a real directory as if it were a link', async () => {
        await mkdir(path.join(root, 'skill'));
        await io.writeFile(path.join(root, 'skill', 'SKILL.md'), 'x');

        await expect(io.removeDirectoryLink(path.join(root, 'skill'))).rejects.toMatchObject({
            code: expect.stringMatching(/^(?:EPERM|EISDIR|ENOTEMPTY|ERR_FS_EISDIR)$/u),
        });
        expect(await io.readFile(path.join(root, 'skill', 'SKILL.md'))).toBe('x');
    });

    it.each(['stdout', 'stderr'])('stops a child that writes more to %s than was allowed', async (stream) => {
        const result = await io.runCommand(process.execPath, ['-e', `process.${stream}.write('x'.repeat(50_000))`], {
            maximumOutputBytes: 1_000,
        });

        expect(result).toEqual({ code: null, stdout: '', stderr: '', termination: 'output_limit' });
    });

    it('survives a child that exits without reading its stdin', async () => {
        const result = await io.runCommand(process.execPath, ['-e', 'process.exit(3)'], { stdin: 'x'.repeat(5_000_000) });

        expect(result.code).toBe(3);
        expect(result.termination).toBeUndefined();
    });

    it('tells a running process from one that has ended', async () => {
        const ended = await io.runCommand(process.execPath, ['-p', 'process.pid']);

        expect(io.isProcessRunning(process.pid)).toBe(true);
        expect(io.isProcessRunning(Number(ended.stdout))).toBe(false);
        expect(io.hostname).not.toBe('');
    });

    it('finds the account home directory when HOME is unset', () => {
        vi.stubEnv('HOME', undefined);
        onTestFinished(() => {
            vi.unstubAllEnvs();
        });

        expect(path.isAbsolute(io.accountHomeDirectory() ?? '')).toBe(true);
    });

    it('subscribes to Ctrl-C only until it is told to stop', () => {
        const before = process.listenerCount('SIGINT');

        const unsubscribe = io.onInterrupt(() => undefined);
        expect(process.listenerCount('SIGINT')).toBe(before + 1);
        unsubscribe();

        expect(process.listenerCount('SIGINT')).toBe(before);
    });
});
