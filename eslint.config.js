'use strict';

const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  {
    // web/.gitignore excludes the SvelteKit build output, but the linter
    // only reads this root config, not nested ignore files.
    ignores: [
      'node_modules/**',
      'coverage/**',
      'data/**',
      'redesign-mockup/**',
      'web/.svelte-kit/**',
      'web/build/**',
    ],
  },
  js.configs.recommended,
  {
    rules: {
      // MUSICALDOWN_API in tiktokClient.js intentionally ignores its
      // url arg (that endpoint is static, unlike the other download
      // strategies) — the leading underscore is this codebase's
      // existing convention for "deliberately unused".
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // eslint.config.js itself, lib/, server.js, scripts/ — Node, CommonJS.
    files: [
      'eslint.config.js',
      'lib/**/*.js',
      'server.js',
      'bun-server.js',
      'scripts/**/*.js',
      'index.js',
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: globals.node,
    },
  },
  {
    files: ['bun-server.js', 'lib/bunRouter.js'],
    languageOptions: {
      globals: { ...globals.browser, Bun: 'readonly' },
    },
  },
  {
    // tests/ — Node + Jest globals, CommonJS.
    files: ['tests/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.jest },
    },
  },
  {
    // SvelteKit browser-side modules use standard Web APIs.
    files: [
      'web/src/lib/**/*.js',
      'web/src/routes/**/*.js',
      'web/src/hooks.server.js',
      'web/static/*.js',
    ],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.browser,
    },
  },
];
