'use strict';

// Covers the P1 Overview additions from plans/ui-ux-polish.md §9: prev/next
// living on the media stage instead of a detached row, a fullscreen toggle
// reacting to the browser's own fullscreenchange event (same pattern as
// lightbox.js), and a persisted, validated slideshow-interval preference.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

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
    else if (url.startsWith('/api/media/media-list')) {
        body = { files: [{ url: '/media-files/a.jpg', type: 'image' }], total: 1 };
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
}

async function setUp(overrides = {}) {
    const { sandbox, elements } = buildDomSandbox('index.html', {
        fetch: successfulFetch,
        ...overrides,
    });
    elements['overview-video'].pause = jest.fn();
    elements['overview-video'].play = jest.fn().mockResolvedValue(undefined);
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'overview-tab.js');
    sandbox.switchTab('overview');
    await flush();
    await flush();
    return { sandbox, elements };
}

describe('Overview unified viewer (P1)', () => {
    test('prev/next sit on the media stage, not a detached row', () => {
        const html = require('fs').readFileSync(
            require('path').join(__dirname, '..', 'public', 'index.html'),
            'utf8',
        );
        const stageMatch = html.match(
            /<div\s+class="overview-media-container media-viewer-stage"\s+id="overview-media-container"\s*>([\s\S]*?)<\/div>\s*<div class="overview-controls">/,
        );
        expect(stageMatch).not.toBeNull();
        expect(stageMatch[1]).toContain('id="overview-prev"');
        expect(stageMatch[1]).toContain('id="overview-next"');
    });

    test('explains the page purpose in an intro line', () => {
        const html = require('fs').readFileSync(
            require('path').join(__dirname, '..', 'public', 'index.html'),
            'utf8',
        );
        expect(html).toMatch(/class="overview-intro"[^>]*>[^<]*slideshow/i);
    });

    test('fullscreen button reflects the browser fullscreenchange event', async () => {
        const { sandbox, elements } = await setUp();
        const fsBtn = elements['overview-fullscreen-btn'];
        const player = elements['overview-player'];

        player.requestFullscreen = jest.fn().mockResolvedValue(undefined);
        fsBtn.fireEvent('click');
        expect(player.requestFullscreen).toHaveBeenCalledTimes(1);

        sandbox.document.fullscreenElement = player;
        sandbox.document.fireEvent('fullscreenchange');
        expect(fsBtn.getAttribute('aria-pressed')).toBe('true');
        expect(fsBtn.getAttribute('aria-label')).toBe('Exit fullscreen');

        sandbox.document.fullscreenElement = null;
        sandbox.document.fireEvent('fullscreenchange');
        expect(fsBtn.getAttribute('aria-pressed')).toBe('false');
        expect(fsBtn.getAttribute('aria-label')).toBe('Fullscreen');
    });

    test('changing the interval select updates and persists the preference', async () => {
        const { sandbox, elements } = await setUp();
        const select = elements['overview-interval'];
        select.value = '8000';
        select.fireEvent('change');

        expect(sandbox.localStorage.getItem('overview-interval-ms')).toBe('8000');
    });

    test('ignores a stale/invalid persisted interval and falls back to the default', async () => {
        const { sandbox, elements } = await setUp();
        sandbox.localStorage.setItem('overview-interval-ms', '999999');
        // Re-run the load path directly — startOverview() (and therefore
        // loadOverviewIntervalPreference()) already ran once during setUp()
        // before this bad value existed.
        sandbox.loadOverviewIntervalPreference();

        expect(elements['overview-interval'].value).toBe('5000');
        expect(sandbox.getItemDuration({ type: 'image' })).toBe(5000);
    });

    test('filters the slideshow by person, media type, and favorite state', async () => {
        const media = [
            { url: '/media-files/a.jpg', type: 'image', author: { handle: '@alice' } },
            { url: '/media-files/b.mp4', type: 'video', author: { handle: '@bob' } },
        ];
        const fetch = (url) => {
            let body = {};
            if (url === '/api/media/favorites') body = { favorites: ['/media-files/b.mp4'] };
            else if (url.startsWith('/api/media/media-list'))
                body = { files: media, total: media.length };
            else if (url === '/api/media/index-status')
                body = { sidecar: 'ok', model: 'test', running: false };
            else if (url === '/api/media/face-coverage') body = { detected: [], indexed: [] };
            else if (url === '/api/media/storage-stats') body = { mediaBytes: 0 };
            else if (url === '/api/media/persons-names') body = { persons: [] };
            else if (url.startsWith('/api/media/persons?')) body = { persons: [], total: 0 };
            else if (url === '/api/media/duplicate-persons') body = { suggestions: [] };
            else if (url === '/api/media/tags') body = { tags: [] };
            return Promise.resolve({ ok: true, status: 200, json: async () => body });
        };
        const { elements } = await setUp({ fetch });

        elements['overview-type-filter'].value = 'video';
        elements['overview-type-filter'].fireEvent('change');
        expect(elements['overview-counter'].textContent).toBe('1 / 1');
        expect(elements['overview-video'].hidden).toBe(false);

        elements['overview-favorites-filter'].checked = true;
        elements['overview-favorites-filter'].fireEvent('change');
        expect(elements['overview-counter'].textContent).toBe('1 / 1');

        elements['overview-person-filter'].value = '@alice';
        elements['overview-person-filter'].fireEvent('change');
        expect(elements['overview-counter'].textContent).toBe('0 / 0');
        expect(elements['overview-empty-state'].hidden).toBe(false);
    });
});
