import { defineConfig } from 'vitest/config';

/** End-to-end tests: the built `dist/modem.js` as a subprocess against the fake Modem over localhost. */
export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        include: ['src/e2e/**/*.e2e.test.ts'],
        globalSetup: ['./src/e2e/build-cli.ts'],
        // Each test spawns real processes that really wait a second or more between polls.
        testTimeout: 60_000,
        fileParallelism: false,
    },
});
