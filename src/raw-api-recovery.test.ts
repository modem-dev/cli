import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProcessCliIo } from './cli-output.ts';
import { readRawApiRecoveryManifest } from './raw-api-recovery.ts';

describe('raw API recovery manifests', () => {
    it('classifies a cleaned-up emitted manifest as a stable unreadable replay file', async () => {
        const root = await mkdtemp(path.join(tmpdir(), 'modem-raw-replay-'));
        const previousXdgCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = root;
        try {
            const io = createProcessCliIo(() => undefined);
            const missingPath = path.join(root, 'modem', 'replay', `${'a'.repeat(64)}.json`);

            await expect(readRawApiRecoveryManifest(io, missingPath, 'a'.repeat(64))).rejects.toMatchObject({
                code: 'CLI_API_REPLAY_FILE_UNREADABLE',
                exitCode: 3,
            });
        } finally {
            if (previousXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
            else process.env.XDG_CACHE_HOME = previousXdgCacheHome;
            await rm(root, { recursive: true, force: true });
        }
    });
});
