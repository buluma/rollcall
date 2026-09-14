'use strict';

// Covers the P1 Favorites changes from plans/ui-ux-polish.md §7: sorting
// and filtering by person and media type. All client-side — the backend
// /api/media/favorites/media route returns the whole (small, user-curated)
// favorites set unpaginated, so there's no server round trip per filter
// change.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

const flush = () => new Promise((resolve) => setImmediate(resolve));

const FILES = [
    {
        url: '/media-files/a.jpg',
        type: 'image',
        createdAt: Math.floor(Date.now() / 1000),
        sourceUrl: 'https://www.tiktok.com/v/1',
        author: { handle: '@bob' },
    },
    {
        url: '/media-files/b.mp4',
        type: 'video',
        createdAt: 100,
        sourceUrl: 'https://www.tiktok.com/v/2',
        author: { handle: '@alice' },
    },
    { url: '/media-files/c.jpg', type: 'image', createdAt: 200, author: { name: 'Carol' } },
];

function fetchFor() {
    return (url) => {
        let body = {};
        if (url === '/api/media/favorites/media') body = { media: FILES };
        else if (url === '/api/media/favorites') body = { favorites: FILES.map((f) => f.url) };
        else if (url === '/api/media/index-status')
            body = { sidecar: 'ok', model: 'test', running: false };
        return Promise.resolve({ ok: true, status: 200, json: async () => body });
    };
}

function cardUrls(elements) {
    return elements['fav-media-grid'].children.map((c) => c.dataset.url);
}

async function setUp() {
    const { sandbox, elements } = buildDomSandbox('index.html', { fetch: fetchFor() });
    loadScripts(
        sandbox,
        'common.js',
        'lightbox.js',
        'app.js',
        'favorites-tab.js',
        'overview-tab.js',
    );
    await sandbox.refreshFavMedia(true);
    await flush();
    return { sandbox, elements };
}

describe('Favorites hierarchy (P1)', () => {
    test('defaults to newest-first', async () => {
        const { elements } = await setUp();
        expect(cardUrls(elements)).toEqual([
            '/media-files/a.jpg',
            '/media-files/c.jpg',
            '/media-files/b.mp4',
        ]);
    });

    test('sorting by oldest-first reverses the order', async () => {
        const { elements } = await setUp();
        elements['fav-sort'].value = 'date-asc';
        elements['fav-sort'].fireEvent('change');

        expect(cardUrls(elements)).toEqual([
            '/media-files/b.mp4',
            '/media-files/c.jpg',
            '/media-files/a.jpg',
        ]);
    });

    test('sorting by person orders by handle/name, falling back to name when no handle exists', async () => {
        const { elements } = await setUp();
        elements['fav-sort'].value = 'person';
        elements['fav-sort'].fireEvent('change');

        // @alice < @bob < Carol
        expect(cardUrls(elements)).toEqual([
            '/media-files/b.mp4',
            '/media-files/a.jpg',
            '/media-files/c.jpg',
        ]);
    });

    test('the person filter populates from the current favorites and narrows the grid', async () => {
        const { elements } = await setUp();
        const options = Array.from(elements['fav-person-filter'].children).map((o) => o.value);
        expect(options).toEqual(['', '@alice', '@bob', 'Carol']);

        elements['fav-person-filter'].value = '@bob';
        elements['fav-person-filter'].fireEvent('change');

        expect(cardUrls(elements)).toEqual(['/media-files/a.jpg']);
    });

    test('the type filter narrows to photos or videos', async () => {
        const { elements } = await setUp();
        const findVideoChip = () =>
            elements['fav-type-filter'].children.find((c) => c.textContent === 'Videos');
        findVideoChip().fireEvent('click');

        expect(cardUrls(elements)).toEqual(['/media-files/b.mp4']);
        // renderFavTypeFilterBar() rebuilds the chip bar from scratch on
        // every click, so the pressed chip has to be re-found afterward
        // rather than re-checking the (now-discarded) pre-click node.
        expect(findVideoChip().getAttribute('aria-pressed')).toBe('true');
    });

    test('source and date filters narrow the current favorites', async () => {
        const { elements } = await setUp();
        const sources = elements['fav-source-filter'].children.map((o) => o.value);
        expect(sources).toEqual(['', 'Local media', 'tiktok.com']);

        elements['fav-source-filter'].value = 'Local media';
        elements['fav-source-filter'].fireEvent('change');
        expect(cardUrls(elements)).toEqual(['/media-files/c.jpg']);

        elements['fav-source-filter'].value = '';
        elements['fav-source-filter'].fireEvent('change');
        elements['fav-date-filter'].value = 'today';
        elements['fav-date-filter'].fireEvent('change');
        expect(cardUrls(elements)).toEqual(['/media-files/a.jpg']);
    });

    test('empty state distinguishes "no favorites" from "no favorites match the filters"', async () => {
        const { elements } = await setUp();
        expect(elements['fav-empty-state'].hidden).toBe(true);

        elements['fav-person-filter'].value = '@alice';
        elements['fav-person-filter'].fireEvent('change');
        const videoChip = Array.from(elements['fav-type-filter'].children).find(
            (c) => c.textContent === 'Photos',
        );
        videoChip.fireEvent('click'); // @alice has no photos — grid goes empty without any favorites being unfavorited

        expect(elements['fav-empty-state'].hidden).toBe(false);
        expect(elements['fav-empty-state'].textContent).toBe(
            'No favorites match the selected filters.',
        );
    });
});
