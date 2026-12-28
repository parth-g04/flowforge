import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', 'apps/web/dist/**', 'playwright-report/**', 'test-results/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // AGENTS.md rule 7: `any` is forbidden — use `unknown` + Zod.
      '@typescript-eslint/no-explicit-any': 'error',
      // AGENTS.md rule 2: no dynamic code evaluation for expressions.
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'vm', message: 'Use JSONLogic (packages/dsl), never vm.' },
            { name: 'node:vm', message: 'Use JSONLogic (packages/dsl), never vm.' },
          ],
        },
      ],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
);
