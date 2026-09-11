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
        else if (url === '/api/media/index-status') body = { sidecar: 'ok', model: 'test', running: false };
        return Promise.resolve({ ok: true, status: 200, json: async () => body });
    };
}

describe('Library hierarchy (P1)', () => {
    test('toolbar splits search/favorites left from select/add-media right', () => {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
        expect(html).toMatch(/<div class="tab-toolbar-left">[\s\S]*photo-search[\s\S]*fav-pill[\s\S]*<\/div>/);
        expect(html).toMatch(/<div class="tab-toolbar-right">[\s\S]*media-select-toggle[\s\S]*add-media-btn[\s\S]*<\/div>/);
    });

    test('coverage summary reports total/with-faces/without-faces/unscanned', async () => {
        const { sandbox, elements } = buildDomSandbox('index.html', {
            fetch: fetchFor({
                coverage: { indexed: ['a', 'b', 'c'], detected: ['a'] },
                libraryTotal: 10,
            }),
        });
        loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js');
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
        loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js');
        await sandbox.refreshCoverage();
        await flush();

        expect(elements['coverage'].textContent).toBe('2 indexed · 1 with faces · 1 without faces');
    });

    test('coverage summary blanks out when face-coverage itself fails', async () => {
        const { sandbox, elements } = buildDomSandbox('index.html', {
            fetch: () => Promise.reject(new Error('network down')),
        });
        loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js');
        await sandbox.refreshCoverage();
        await flush();

        expect(elements['coverage'].textContent).toBe('');
    });
});
