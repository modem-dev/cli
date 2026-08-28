import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        silent: 'passed-only',
        setupFiles: ['./src/test-catalog-setup.ts'],
    },
});
