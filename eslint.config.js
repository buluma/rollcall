'use strict';

const js = require('@eslint/js');
const globals = require('globals');

// Browser scripts (public/) load as plain <script> tags, no bundler/module
// system — common.js and lightbox.js define these and app.js/person.js
// consume them as implicit globals. Listed explicitly (rather than turning
// off no-undef) so a real typo/undefined-global in those files still gets
// caught.
const sharedBrowserGlobals = {
  getStoredToken: 'readonly',
  setStoredToken: 'readonly',
  clearStoredToken: 'readonly',
  fetchJson: 'readonly',
  resyncStoredToken: 'readonly',
  openLightbox: 'readonly',
  formatCount: 'readonly',
  formatDate: 'readonly',
  renderMediaCardMeta: 'readonly',
  extractHashtags: 'readonly',
  wireHoverPlay: 'readonly',
  wireSidebarToggle: 'readonly',
  formatBytes: 'readonly',
  refreshStorageStats: 'readonly',
  buildMediaThumbEl: 'readonly',
  buildMediaCard: 'readonly',
  gridThumbUrl: 'readonly',
  isTypingTarget: 'readonly',
  showToast: 'readonly',
  updateSidebarJobsIndicator: 'readonly',
  closeMobileSidebarDrawer: 'readonly',
  partitionBatchDeleteResult: 'readonly',
};

module.exports = [
  { ignores: ['node_modules/**', 'coverage/**', 'data/**'] },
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
    // public/ — plain browser <script> tags, not modules or CommonJS.
    files: ['public/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: globals.browser,
    },
  },
  {
    // app.js/person.js/command-palette.js/lightbox.js/
    // shortcuts-cheatsheet.js consume common.js's functions as
    // globals — lightbox.js also uses renderMediaCardMeta/fetchJson
    // for its metadata panel, shortcuts-cheatsheet.js uses
    // isTypingTarget — not common.js itself, which is where they're
    // declared (declaring them as globals there too would conflict
    // with its own declarations).
    files: [
      'public/app.js',
      'public/person.js',
      'public/command-palette.js',
      'public/lightbox.js',
      'public/shortcuts-cheatsheet.js',
    ],
    languageOptions: {
      globals: sharedBrowserGlobals,
    },
  },
  {
    // Tampermonkey userscript — runs in the browser on tiktok.com with
    // the GM_* APIs its @grant headers request, not under Node.
    files: ['scripts/send-tiktok-to-rollcall.js'],
    languageOptions: {
      sourceType: 'script',
      globals: {
        ...globals.browser,
        GM_getValue: 'readonly',
        GM_setValue: 'readonly',
        GM_registerMenuCommand: 'readonly',
        GM_xmlhttpRequest: 'readonly',
      },
    },
  },
];
