import { RuleTester } from 'oxlint/plugins-dev';
import { noModuleMockingRule } from './rules/no-module-mocking.ts';
import { noRuntimeTypeofRule } from './rules/no-runtime-typeof.ts';
import { noUnknownParametersRule } from './rules/no-unknown-parameters.ts';
import { noUnknownReturnsRule } from './rules/no-unknown-returns.ts';
import { noUnsafeDictionaryTypeRule } from './rules/no-unsafe-dictionary-type.ts';
import { requireSafetyCommentForTypeAssertionRule } from './rules/require-safety-comment-for-type-assertion.ts';

const tester = new RuleTester({ languageOptions: { sourceType: 'module', parserOptions: { lang: 'ts' } } });

tester.run('no-module-mocking', noModuleMockingRule, {
    valid: [
        `import { vi } from 'vitest'; vi.spyOn(io, 'readFile');`,
        `import { vi } from 'vitest'; vi.fn();`,
        // A `mock` method on something that is not the test framework.
        `const vi = createServer(); vi.mock('/path');`,
    ],
    invalid: [
        { code: `import { vi } from 'vitest'; vi.mock('./cli-io.ts');`, errors: [{ messageId: 'moduleMock' }] },
        { code: `import { vi as v } from 'vitest'; v.doMock('./cli-io.ts');`, errors: [{ messageId: 'moduleMock' }] },
        { code: `vi['mock']('./cli-io.ts');`, errors: [{ messageId: 'moduleMock' }] },
    ],
});

tester.run('no-runtime-typeof', noRuntimeTypeofRule, {
    valid: [`type Io = typeof processIo;`, `const name = schema.parse(input);`],
    invalid: [
        { code: `if (typeof body === 'string') write(body);`, errors: [{ messageId: 'runtimeTypeof' }] },
        {
            code: `function isText(value: string | number): value is string { return typeof value === 'string'; }`,
            errors: [{ messageId: 'runtimeTypeof' }],
        },
    ],
});

tester.run('no-unknown-parameters', noUnknownParametersRule, {
    valid: [
        `function render(payload: CliProtocolValue): string { return ''; }`,
        // An error's cause is the one input that is genuinely unknown.
        `function wrap(cause: unknown): CliExit { return new CliExit('failed', 1, { cause }); }`,
        `try { run(); } catch (error) { report(error); }`,
    ],
    invalid: [
        { code: `function render(payload: unknown): string { return ''; }`, errors: [{ messageId: 'unknownParameter' }] },
        { code: `type Render = (payload: unknown) => string;`, errors: [{ messageId: 'unknownParameter' }] },
    ],
});

tester.run('no-unknown-returns', noUnknownReturnsRule, {
    valid: [
        `function decode(text: string): DecodedJsonValue { return decodeJson(text); }`,
        `function cast<Value>(): Value { return value; }`,
    ],
    invalid: [
        { code: `function decode(text: string): unknown { return JSON.parse(text); }`, errors: [{ messageId: 'unknownReturn' }] },
        { code: `async function read(): Promise<unknown> { return body; }`, errors: [{ messageId: 'unknownReturn' }] },
        { code: `type Body = unknown; function read(): Body { return body; }`, errors: [{ messageId: 'unknownReturn' }] },
    ],
});

tester.run('no-unsafe-dictionary-type', noUnsafeDictionaryTypeRule, {
    valid: [`const headers: Record<string, string> = {};`, `interface Meta { [field: string]: CliProtocolValue | undefined; }`],
    invalid: [
        { code: `const body: Record<string, unknown> = {};`, errors: [{ messageId: 'unsafeDictionary' }] },
        { code: `interface Meta { [field: string]: any; }`, errors: [{ messageId: 'unsafeDictionary' }] },
        // One report per type, at the outermost dictionary.
        { code: `type Loose = unknown; const body: Readonly<Record<string, Loose>> = {};`, errors: [{ messageId: 'unsafeDictionary' }] },
    ],
});

tester.run('require-safety-comment-for-type-assertion', requireSafetyCommentForTypeAssertionRule, {
    valid: [
        `const events = ['init_started'] as const;`,
        `// SAFETY: the server is listening on a TCP port, so its address is an AddressInfo.\nconst address = server.address() as AddressInfo;`,
    ],
    invalid: [
        { code: `const address = server.address() as AddressInfo;`, errors: [{ messageId: 'missingSafetyComment' }] },
        {
            code: `// The address is known.\nconst address = server.address() as AddressInfo;`,
            errors: [{ messageId: 'missingSafetyComment' }],
        },
        // A chained assertion is two assertions, and both need the justification.
        { code: `const io = value as unknown as CliIo;`, errors: 2 },
    ],
});
