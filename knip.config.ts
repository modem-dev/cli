import type { KnipConfig } from 'knip';

/**
 * Dead-code check. `pnpm deadcode` runs it twice: over the whole repository, then with `--production` over what
 * ships alone (the patterns marked `!`), where a file or export that only tests use is dead.
 */
export default function createKnipConfig(options: { production?: boolean }): KnipConfig {
    return {
        entry: [
            'src/index.ts!',
            // Runs the CLI from source; the OpenAPI refresh and the subprocess tests start it by path.
            'bin/modem.js',
            'scripts/*.mjs',
        ],
        project: [
            'src/**/*.ts!',
            'bin/**/*.js',
            'scripts/**/*.mjs',
            'tools/**/*.ts',
            'types/**/*.ts',
            '!src/**/*.test.ts!',
            '!src/**/test-*.ts!',
            '!src/testing/**!',
            '!src/e2e/**!',
            '!src/hosts/**!',
        ],
        // A helper may be exported for its own unit test while its module is what calls it in production. In the full
        // run, only types may be exported without an importer: they are named in exported signatures.
        ignoreExportsUsedInFile: options.production === true ? true : { interface: true, type: true },
    };
}
