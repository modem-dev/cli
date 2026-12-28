#!/usr/bin/env node
/** Builds the publishable ESM executable because Node does not type-strip TypeScript inside node_modules. */
import { chmod, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const packageRoot = path.resolve(import.meta.dirname, '..');
const outputDirectory = path.join(packageRoot, 'dist');
const outputPath = path.join(outputDirectory, 'modem.js');

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });
await build({
    entryPoints: [path.join(packageRoot, 'src/index.ts')],
    outfile: outputPath,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: { js: '#!/usr/bin/env node' },
    logLevel: 'info',
});
await chmod(outputPath, 0o755);

process.stdout.write(`Built ${path.relative(process.cwd(), outputPath)}\n`);
