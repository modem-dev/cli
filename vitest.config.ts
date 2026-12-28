import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        silent: 'passed-only',
        setupFiles: ['./src/test-catalog-setup.ts'],
        // End-to-end tests run the built executable and have their own config: `pnpm test:e2e`. So do the
        // host conformance tests, which also run the real coding-agent CLIs: `pnpm test:hosts`.
        exclude: [...configDefaults.exclude, 'src/e2e/**', 'src/hosts/**'],
    },
});
