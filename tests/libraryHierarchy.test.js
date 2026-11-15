'use strict';

// Covers the P1 Library hierarchy changes from plans/ui-ux-polish.md §6:
// the toolbar's left/right split and the compact has-faces/without-faces/
// unscanned coverage summary (replacing the old single "N of M indexed
// files have faces" sentence).

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');
const fs = require('fs');
const path = require('path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fetchFor({ coverage, libraryTotal, failTotal } = {}) {
  return (url) => {
    if (url === '/api/media/face-coverage') {
      return Promise.resolve({ ok: true, status: 200, json: async () => coverage });
    }
    if (url === '/api/media/media-list?limit=1&offset=0') {
      if (failTotal) return Promise.reject(new Error('boom'));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ files: [], total: libraryTotal }),
      });
    }
    let body = {};
    if (url === '/api/media/storage-stats') body = { mediaBytes: 0 };
    else if (url === '/api/media/favorites') body = { favorites: [] };
    else if (url === '/api/media/persons-names') body = { persons: [] };
    else if (url.startsWith('/api/media/persons?')) body = { persons: [], total: 0 };
    else if (url === '/api/media/duplicate-persons') body = { suggestions: [] };
    else if (url === '/api/media/tags') body = { tags: [] };
    else if (url.startsWith('/api/media/media-list')) body = { files: [], total: 0 };
    else if (url === '/api/media/index-status')
      body = { sidecar: 'ok', model: 'test', running: false };
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
  };
}

describe('Library hierarchy (P1)', () => {
  test('keeps search and import primary and discloses optional controls', () => {
    const { JSDOM } = require('jsdom');
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    const document = new JSDOM(html).window.document;
    const primary = document.querySelector('.library-primary-toolbar');
    expect(primary.querySelector('#photo-search')).not.toBeNull();
    expect(document.querySelector('.sidebar #add-media-btn')).not.toBeNull();
    expect(primary.querySelector('#media-sort')).toBeNull();
    for (const id of ['media-date-filter', 'media-sort', 'saved-collection']) {
      expect(document.getElementById(id).closest('.control-panel-content').hidden).toBe(true);
    }
  });

  test('separates the Library and Vault sections visually', () => {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    expect(html).toContain('data-tab="photos"');
    expect(html).toContain('>Library</span>');
    expect(html).toContain('data-tab="vault"');
    expect(html).toContain('>Vault</span>');
    expect(html).toContain('id="media-scope-label"');
  });

  test('coverage summary reports total/with-faces/without-faces/unscanned', async () => {
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: fetchFor({
        coverage: { indexed: ['a', 'b', 'c'], detected: ['a'] },
        libraryTotal: 10,
      }),
    });
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');
    await sandbox.refreshCoverage();
    await flush();

    expect(elements['coverage'].textContent).toBe(
      'All media: 10 total · 1 with faces · 2 without faces · 7 unscanned',
    );
  });

  test('coverage summary degrades gracefully when the total lookup fails', async () => {
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: fetchFor({
        coverage: { indexed: ['a', 'b'], detected: ['a'] },
        failTotal: true,
      }),
    });
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');
    await sandbox.refreshCoverage();
    await flush();

    expect(elements['coverage'].textContent).toBe(
      'All media: 2 indexed · 1 with faces · 1 without faces',
    );
  });

  test('coverage summary blanks out when face-coverage itself fails', async () => {
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: () => Promise.reject(new Error('network down')),
    });
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');
    await sandbox.refreshCoverage();
    await flush();

    expect(elements['coverage'].textContent).toBe('');
  });

  test('shows photo/video counts and filters the Library by type', async () => {
    const urls = [];
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) => {
        urls.push(url);
        let body = {};
        if (url.startsWith('/api/media/media-list')) {
          body = {
            files: [],
            total: 0,
            typeCounts: { image: 5, video: 3 },
          };
        } else if (url === '/api/media/tags') body = { tags: [] };
        else if (url === '/api/media/face-coverage') body = { indexed: [], detected: [] };
        return Promise.resolve({ ok: true, status: 200, json: async () => body });
      },
    });
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');

    sandbox.renderMediaTypeSummary({ image: 5, video: 3 });
    sandbox.renderMediaTypeFilterBar();
    expect(elements['media-type-summary'].textContent).toBe('This view: 5 photos · 3 videos');
    expect(elements['media-type-filter'].children).toHaveLength(3);
    expect(elements['media-type-filter'].children[0].getAttribute('aria-pressed')).toBe('true');

    elements['media-type-filter'].children[1].onclick();
    await flush();
    expect(urls.some((url) => url.includes('type=image'))).toBe(true);
    expect(elements['media-type-filter'].children[1].getAttribute('aria-pressed')).toBe('true');
    expect(elements['media-type-filter'].children[0].getAttribute('aria-pressed')).toBe('false');
  });
});
