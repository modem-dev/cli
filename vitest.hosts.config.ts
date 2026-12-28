import { defineConfig } from 'vitest/config';

/**
 * Host conformance tests: the built `dist/modem.js` beside the REAL coding-agent CLIs found on PATH
 * (`claude`, `codex`, `cursor-agent`), each in a throwaway HOME and project directory. They check that what
 * `modem mcp install` writes is what the real tool reads. A tool that is not installed is skipped, by name.
 */
export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        include: ['src/hosts/**/*.hosts.test.ts'],
        globalSetup: ['./src/e2e/build-cli.ts'],
        // Shows each host's detected version, and the reason for a skipped one, in the run's output.
        reporters: ['verbose'],
        // Real binaries start slowly, and some check the server they are asked about.
        testTimeout: 180_000,
        hookTimeout: 60_000,
        fileParallelism: false,
    },
});
