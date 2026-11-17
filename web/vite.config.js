import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8012',
      '/tiktok': 'http://127.0.0.1:8012',
      '/media-files': 'http://127.0.0.1:8012',
      '/health': 'http://127.0.0.1:8012',
      '/index.html': 'http://127.0.0.1:8012',
      '/person.html': 'http://127.0.0.1:8012',
      '/common.js': 'http://127.0.0.1:8012',
      '/merge-preview.js': 'http://127.0.0.1:8012',
      '/sidebar.js': 'http://127.0.0.1:8012',
      '/lightbox.js': 'http://127.0.0.1:8012',
      '/app.js': 'http://127.0.0.1:8012',
      '/navigation.js': 'http://127.0.0.1:8012',
      '/add-media.js': 'http://127.0.0.1:8012',
      '/people-tab.js': 'http://127.0.0.1:8012',
      '/photos-tab.js': 'http://127.0.0.1:8012',
      '/inbox-tab.js': 'http://127.0.0.1:8012',
      '/review-tab.js': 'http://127.0.0.1:8012',
      '/maintenance-tab.js': 'http://127.0.0.1:8012',
      '/duplicates-tab.js': 'http://127.0.0.1:8012',
      '/reverse-search.js': 'http://127.0.0.1:8012',
      '/favorites-tab.js': 'http://127.0.0.1:8012',
      '/following-tab.js': 'http://127.0.0.1:8012',
      '/albums-tab.js': 'http://127.0.0.1:8012',
      '/overview-tab.js': 'http://127.0.0.1:8012',
      '/person.js': 'http://127.0.0.1:8012',
      '/command-palette.js': 'http://127.0.0.1:8012',
      '/shortcuts-cheatsheet.js': 'http://127.0.0.1:8012',
    },
  },
  plugins: [
    sveltekit({
      compilerOptions: {
        // Force runes mode for the project, except for libraries. Can be removed in svelte 6.
        runes: ({ filename }) =>
          filename.split(/[/\\]/).includes('node_modules') ? undefined : true,
      },

      // The browser UI runs as its own Node process behind the existing proxy.
      adapter: adapter(),
    }),
  ],
});
