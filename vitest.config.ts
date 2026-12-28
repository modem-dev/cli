import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        globals: true,
        silent: 'passed-only',
        // End-to-end tests run the built executable and have their own config: `pnpm test:e2e`. So do the
        // host conformance tests, which also run the real coding-agent CLIs: `pnpm test:hosts`.
        exclude: [...configDefaults.exclude, 'src/e2e/**', 'src/hosts/**'],
        coverage: {
            provider: 'v8',
            include: ['src/**/*.ts'],
            exclude: ['src/**/*.test.ts', 'src/**/test-*.ts', 'src/testing/**', 'src/e2e/**', 'src/hosts/**', 'src/index.ts'],
            // Under node_modules so a report is never committed, formatted or linted.
            reportsDirectory: 'node_modules/.coverage',
            reporter: ['text', 'json', 'json-summary'],
            // The level the suite reaches, rounded down. Raise these as coverage rises; lowering one needs a reason.
            // The per-directory ones cover the code that handles credentials, untrusted responses and telemetry.
            thresholds: {
                statements: 95,
                branches: 90,
                functions: 94,
                lines: 97,
                'src/auth/**': { statements: 96, branches: 93, functions: 93, lines: 98 },
                'src/http/**': { statements: 96, branches: 93, functions: 92, lines: 99 },
                'src/safety/**': { statements: 93, branches: 87, functions: 97, lines: 96 },
                'src/telemetry/**': { statements: 97, branches: 90, functions: 90, lines: 99 },
            },
        },
    },
});
