import eslint from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig([
  globalIgnores([
    '**/dist/',
    'coverage/',
    'playwright-report/',
    'test-results/',
    'validation-results/',
    'data/',
  ]),
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['*.{mjs,ts}', 'server/**/*.ts', 'tests/**/*.ts', 'frontend/vite.config.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['frontend/src/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },
]);
