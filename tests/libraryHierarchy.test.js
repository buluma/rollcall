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
  test('toolbar splits search/favorites left from select/add-media right', () => {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');

    // Non-greedy and anchored to each group's own closing </div> — a
    // greedy [\s\S]* would happily match all the way to the last
    // </div> in the file, so this would "pass" even if photo-search/
    // fav-pill weren't actually inside .tab-toolbar-left at all.
    const leftMatch = html.match(/<div class="tab-toolbar-left">([\s\S]*?)<\/div>/);
    const rightMatch = html.match(/<div class="tab-toolbar-right">([\s\S]*?)<\/div>/);
    expect(leftMatch).not.toBeNull();
    expect(rightMatch).not.toBeNull();

    const left = leftMatch[1];
    const right = rightMatch[1];
    expect(left).toContain('id="photo-search"');
    expect(left).toContain('id="fav-pill"');
    expect(left).toContain('title="Open the Favorites tab"');
    expect(right).toContain('id="media-select-toggle"');
    expect(right).toContain('id="add-media-btn"');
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
      '10 total · 1 with faces · 2 without faces · 7 unscanned',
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

    expect(elements['coverage'].textContent).toBe('2 indexed · 1 with faces · 1 without faces');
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

  test('shows vaulted/unvaulted counts and filters the Library visibly', async () => {
    const urls = [];
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) => {
        urls.push(url);
        let body = {};
        if (url.startsWith('/api/media/media-list')) {
          body = {
            files: [],
            total: 0,
            vaultCounts: { vaulted: 1, unvaulted: 2 },
          };
        } else if (url === '/api/media/tags') body = { tags: [] };
        else if (url === '/api/media/face-coverage') body = { indexed: [], detected: [] };
        return Promise.resolve({ ok: true, status: 200, json: async () => body });
      },
    });
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');

    sandbox.renderMediaVaultSummary({ vaulted: 1, unvaulted: 2 });
    sandbox.renderMediaVaultFilterBar();
    expect(elements['media-vault-summary'].textContent).toBe('1 vaulted · 2 unvaulted');
    expect(elements['media-vault-filter'].children).toHaveLength(3);
    expect(elements['media-vault-filter'].children[0].getAttribute('aria-pressed')).toBe('true');

    elements['media-vault-filter'].children[1].onclick();
    await flush();
    expect(urls.some((url) => url.includes('vault=vaulted'))).toBe(true);
    expect(elements['media-vault-filter'].children[1].getAttribute('aria-pressed')).toBe('true');
    expect(elements['media-vault-filter'].children[0].getAttribute('aria-pressed')).toBe('false');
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
    expect(elements['media-type-summary'].textContent).toBe('5 photos · 3 videos');
    expect(elements['media-type-filter'].children).toHaveLength(3);
    expect(elements['media-type-filter'].children[0].getAttribute('aria-pressed')).toBe('true');

    elements['media-type-filter'].children[1].onclick();
    await flush();
    expect(urls.some((url) => url.includes('type=image'))).toBe(true);
    expect(elements['media-type-filter'].children[1].getAttribute('aria-pressed')).toBe('true');
    expect(elements['media-type-filter'].children[0].getAttribute('aria-pressed')).toBe('false');
  });
});
