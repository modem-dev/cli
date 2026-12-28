import { eslintCompatPlugin } from '@oxlint/plugins';
import { noModuleMockingRule } from './rules/no-module-mocking.ts';
import { noRuntimeTypeofRule } from './rules/no-runtime-typeof.ts';
import { noUnknownParametersRule } from './rules/no-unknown-parameters.ts';
import { noUnknownReturnsRule } from './rules/no-unknown-returns.ts';
import { noUnsafeDictionaryTypeRule } from './rules/no-unsafe-dictionary-type.ts';
import { requireSafetyCommentForTypeAssertionRule } from './rules/require-safety-comment-for-type-assertion.ts';

/**
 * Lint rules for type evidence at boundaries and for the no-module-mocking test principle.
 * Adapted from https://github.com/dmmulroy/anti-slop (MIT, see LICENSE in this directory).
 */
const antiSlopPlugin = eslintCompatPlugin({
    meta: { name: 'anti-slop' },
    rules: {
        'no-module-mocking': noModuleMockingRule,
        'no-runtime-typeof': noRuntimeTypeofRule,
        'no-unsafe-dictionary-type': noUnsafeDictionaryTypeRule,
        'no-unknown-parameters': noUnknownParametersRule,
        'no-unknown-returns': noUnknownReturnsRule,
        'require-safety-comment-for-type-assertion': requireSafetyCommentForTypeAssertionRule,
    },
});

export default antiSlopPlugin;
