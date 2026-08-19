import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';
import { CliExit } from '../core/cli-errors.ts';
import { directoryLinkType } from '../output/cli-output.ts';
import { assertNoSymlinkOrJunctionAncestors, pathsResolveToSameRealIdentity } from './fs-containment.ts';

describe('fs containment', () => {
    it('allows a path whose existing ancestors are real directories', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-fs-containment-ok-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const nested = path.join(root, 'agents', 'skills', 'modem-cli');
        await mkdir(path.dirname(nested), { recursive: true });

        await expect(assertNoSymlinkOrJunctionAncestors(nested, { boundaryDirectory: root })).resolves.toBeUndefined();
    });

    it('rejects a detectable symlink ancestor before a sensitive write', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-fs-containment-link-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const realAgents = path.join(root, 'real-agents');
        const project = path.join(root, 'project');
        await mkdir(realAgents, { recursive: true });
        await mkdir(project, { recursive: true });
        await symlink(realAgents, path.join(project, '.agents'), directoryLinkType(process.platform));
        const installPath = path.join(project, '.agents', 'skills', 'modem-cli');

        await expect(assertNoSymlinkOrJunctionAncestors(installPath, { boundaryDirectory: project })).rejects.toMatchObject({
            code: 'CLI_FS_ANCESTOR_SYMLINK_REJECTED',
            safeDetails: expect.objectContaining({ path: installPath, ancestor: path.join(project, '.agents') }),
        } satisfies Partial<CliExit>);
    });

    it('does not treat the final leaf symlink as an ancestor refusal', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-fs-containment-leaf-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const target = path.join(root, 'target');
        const leaf = path.join(root, 'leaf');
        await mkdir(target);
        await symlink(target, leaf, directoryLinkType(process.platform));

        await expect(assertNoSymlinkOrJunctionAncestors(leaf, { boundaryDirectory: root })).resolves.toBeUndefined();
    });

    it('ignores platform path aliases above the containment boundary', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-fs-containment-boundary-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const nested = path.join(root, 'skills', 'modem-cli');
        await mkdir(path.dirname(nested), { recursive: true });

        // macOS exposes `/var` → `/private/var`; walking past `root` would otherwise refuse every temp path.
        await expect(assertNoSymlinkOrJunctionAncestors(nested, { boundaryDirectory: root })).resolves.toBeUndefined();
    });

    it('matches equivalent lexical paths by real identity and rejects distinct directories', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-fs-containment-identity-'));
        onTestFinished(async () => rm(root, { recursive: true, force: true }));
        const canonical = path.join(root, 'skills', 'modem-cli');
        const aliasParent = path.join(root, 'alias-parent');
        await mkdir(canonical, { recursive: true });
        await mkdir(aliasParent, { recursive: true });
        const alias = path.join(aliasParent, 'modem-cli');
        await symlink(canonical, alias, directoryLinkType(process.platform));
        const other = path.join(root, 'other-skill');
        await mkdir(other);

        const viaDots = path.join(root, 'skills', 'ignored', '..', 'modem-cli');
        expect(await pathsResolveToSameRealIdentity(viaDots, canonical)).toBe(true);
        expect(await pathsResolveToSameRealIdentity(alias, canonical)).toBe(true);
        expect(await pathsResolveToSameRealIdentity(other, canonical)).toBe(false);
        expect(await pathsResolveToSameRealIdentity(path.join(root, 'missing'), canonical)).toBe(false);
    });
});
