'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function successfulFetch(url) {
    let body = {};
    if (url === '/api/media/index-status') body = { sidecar: 'ok', model: 'test', running: false };
    else if (url === '/api/media/face-coverage') body = { detected: [], indexed: [] };
    else if (url === '/api/media/storage-stats') body = { mediaBytes: 0 };
    else if (url === '/api/media/favorites') body = { favorites: [] };
    else if (url === '/api/media/persons-names') body = { persons: [] };
    else if (url.startsWith('/api/media/persons?')) body = { persons: [], total: 0 };
    else if (url === '/api/media/duplicate-persons') body = { suggestions: [] };
    else if (url === '/api/media/tags') body = { tags: [] };
    else if (url.startsWith('/api/media/media-list')) body = { files: [], total: 0 };
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
}

describe('UI/UX plan completion', () => {
    test('shared browse context round-trips and skeletons reserve grid space', () => {
        const { sandbox, elements } = buildDomSandbox('index.html');
        loadScripts(sandbox, 'common.js');
        sandbox.writeBrowseContext({ activeTab: 'photos', mediaDensity: 'compact' });
        expect(sandbox.readBrowseContext()).toEqual({
            activeTab: 'photos',
            mediaDensity: 'compact',
        });

        sandbox.renderGridSkeleton(elements['media-grid'], 3);
        expect(elements['media-grid'].getAttribute('aria-busy')).toBe('true');
        expect(elements['media-grid'].children).toHaveLength(3);
        expect(elements['media-grid'].children[0].className).toContain('skeleton-card');
        sandbox.clearGridSkeleton(elements['media-grid']);
        expect(elements['media-grid'].children).toHaveLength(0);
    });

    test('rejects malformed browse-context shapes', () => {
        const { sandbox } = buildDomSandbox('index.html');
        loadScripts(sandbox, 'common.js');

        for (const value of ['null', '[]', '"photos"', '42']) {
            sandbox.sessionStorage.setItem('rollcall-browse-context-v1', value);
            expect(sandbox.readBrowseContext()).toEqual({});
        }
    });

    test('restores searches, filters, sorting, and density before loading grids', async () => {
        const { sandbox, elements } = buildDomSandbox('index.html', { fetch: successfulFetch });
        sandbox.sessionStorage.setItem(
            'rollcall-browse-context-v1',
            JSON.stringify({
                activeTab: 'photos',
                searchTerm: 'alice',
                hideSingles: false,
                personsSort: '',
                photoSearchTerm: 'beach',
                mediaCoverageFilter: 'faces',
                mediaSort: 'name',
                mediaDensity: 'compact',
            }),
        );
        loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'overview-tab.js');
        for (let i = 0; i < 8; i++) await flush();

        expect(elements.search.value).toBe('alice');
        expect(elements['hide-singles'].checked).toBe(false);
        expect(elements['photo-search'].value).toBe('beach');
        expect(elements['media-sort'].value).toBe('name');
        expect(elements['media-grid'].dataset.density).toBe('compact');
        expect(elements['review-count'].getAttribute('aria-label')).toBe(
            '0 possible duplicates to review',
        );
    });

    test('name sorting omits chronological rows and the date indicator', () => {
        const { sandbox, elements } = buildDomSandbox('index.html', { fetch: successfulFetch });
        loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'overview-tab.js');

        const rowTypes = vm.runInContext(
            `
            mediaFiles = [
                { url: '/media-files/alice.jpg', type: 'image', createdAt: 1789056000 },
                { url: '/media-files/bob.jpg', type: 'image', createdAt: 1788969600 }
            ];
            mediaSort = 'name';
            activeTab = 'photos';
            buildMediaRows();
            updateMediaDateIndicator();
            mediaRows.map((row) => row.type);
        `,
            sandbox,
        );

        expect([...rowTypes]).toEqual(['cards', 'cards']);
        expect(elements['media-date-indicator'].hidden).toBe(true);

        const chronologicalTypes = vm.runInContext(
            `
            mediaSort = 'date-desc';
            buildMediaRows();
            mediaRows.map((row) => row.type);
        `,
            sandbox,
        );
        expect([...chronologicalTypes]).toEqual(['header', 'cards', 'header', 'cards']);
    });

    test('density changes invalidate cached virtual-row measurements', () => {
        const { sandbox, elements } = buildDomSandbox('index.html', { fetch: successfulFetch });
        loadScripts(
            sandbox,
            'common.js',
            'lightbox.js',
            'app.js',
            'photos-tab.js',
            'overview-tab.js',
        );
        vm.runInContext(
            `
            mediaRowHeights = [420];
            mediaRowKeys = ['c:/media-files/old.jpg'];
            renderMedia = () => {};
        `,
            sandbox,
        );

        elements['media-density'].value = 'compact';
        elements['media-density'].fireEvent('change');

        expect(vm.runInContext('mediaRowHeights.length', sandbox)).toBe(0);
        expect(vm.runInContext('mediaRowKeys.length', sandbox)).toBe(0);
    });

    test('restores scroll only after the selected tab loader settles', async () => {
        let resolveFavorites;
        const scrollTo = jest.fn();
        const fetch = (url) => {
            if (url === '/api/media/favorites/media') {
                return new Promise((resolve) => {
                    resolveFavorites = resolve;
                });
            }
            return successfulFetch(url);
        };
        const { sandbox } = buildDomSandbox('index.html', {
            fetch,
            window: { scrollTo },
        });
        sandbox.sessionStorage.setItem(
            'rollcall-browse-context-v1',
            JSON.stringify({
                activeTab: 'favorites',
                scrollY: 900,
            }),
        );
        loadScripts(
            sandbox,
            'common.js',
            'lightbox.js',
            'app.js',
            'favorites-tab.js',
            'overview-tab.js',
        );
        for (let i = 0; i < 8; i++) await flush();

        expect(resolveFavorites).toEqual(expect.any(Function));
        expect(scrollTo).not.toHaveBeenCalled();

        resolveFavorites({ ok: true, status: 200, json: async () => ({ media: [] }) });
        for (let i = 0; i < 4; i++) await flush();
        expect(scrollTo).toHaveBeenCalledWith(0, 900);
    });

    test('markup exposes the remaining grid controls, Overview filters, and sidebar explanations', () => {
        const index = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
        const person = fs.readFileSync(path.join(PUBLIC_DIR, 'person.html'), 'utf8');
        const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');

        for (const id of [
            'media-sort',
            'media-density',
            'fav-source-filter',
            'fav-date-filter',
            'overview-person-filter',
            'overview-type-filter',
            'overview-favorites-filter',
        ]) {
            expect(index).toContain(`id="${id}"`);
        }
        for (const id of ['person-media-sort', 'person-type-filter', 'person-media-density']) {
            expect(person).toContain(`id="${id}"`);
        }
        expect(index).toMatch(/data-tab="review"[^>]+title=/);
        expect(index).toMatch(/id="review-count"[^>]+aria-live="polite"/);
        expect(css).toMatch(/\.media-grid\[data-density=['"]compact['"]\]/);
        expect(css).toContain('.skeleton-card');
    });
});
