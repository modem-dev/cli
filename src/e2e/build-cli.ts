import { execFileSync } from 'node:child_process';
import path from 'node:path';

/** Builds `dist/modem.js` once before the end-to-end suite, exactly as `prepack` does. */
export default function buildCli(): void {
    const packageRoot = path.resolve(import.meta.dirname, '../..');
    execFileSync(process.execPath, [path.join(packageRoot, 'scripts/build-package.mjs')], { cwd: packageRoot, stdio: 'pipe' });
}
