'use strict';

// Covers the P1 unified-viewer additions to public/lightbox.js from
// plans/ui-ux-polish.md §8: one consistent top-right action area
// (favorite/download/fit/fullscreen/details/close), an actual-size toggle
// for images, a fullscreen toggle reacting to the browser's own
// fullscreenchange event, and a live region announcing the current item.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

function findByClassName(container, className) {
    if (container.className === className) return container;
    for (const child of container.children || []) {
        const match = findByClassName(child, className);
        if (match) return match;
    }
    return null;
}

function setUp() {
    const { sandbox } = buildDomSandbox('index.html', {});
    loadScripts(sandbox, 'common.js', 'lightbox.js');
    return sandbox;
}

const makeFiles = () => [
    { url: '/media-files/a.jpg', type: 'image' },
    { url: '/media-files/b.mp4', type: 'video' },
];

describe('lightbox.js unified viewer', () => {
    it('groups favorite/download/fit/fullscreen/details/close into one action area', () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0, { favorite: { isFavorite: () => false, onToggleFavorite: () => {} } });
        const root = findByClassName(sandbox.document.body, 'lightbox');
        const actions = findByClassName(root, 'lightbox-actions');

        expect(actions).not.toBeNull();
        expect(actions.children.map((c) => c.className)).toEqual([
            'lightbox-action-btn lightbox-fav',
            'lightbox-action-btn lightbox-download',
            'lightbox-action-btn lightbox-fit',
            'lightbox-action-btn lightbox-fullscreen',
            'lightbox-action-btn lightbox-info',
            'lightbox-action-btn lightbox-close',
        ]);
    });

    it('sets the download link to the current file', () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0);
        const root = findByClassName(sandbox.document.body, 'lightbox');
        const downloadBtn = findByClassName(root, 'lightbox-action-btn lightbox-download');

        expect(downloadBtn.href).toBe('/media-files/a.jpg');
        expect(downloadBtn.download).toBe('a.jpg');

        sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
        expect(downloadBtn.href).toBe('/media-files/b.mp4');
        expect(downloadBtn.download).toBe('b.mp4');
    });

    it('hides the fit/actual-size toggle for video and toggles it for images', () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0); // starts on the image
        const root = findByClassName(sandbox.document.body, 'lightbox');
        const fitBtn = findByClassName(root, 'lightbox-action-btn lightbox-fit');
        const stage = findByClassName(root, 'lightbox-stage');

        expect(fitBtn.hidden).toBe(false);
        expect(stage.classList.contains('is-actual-size')).toBe(false);

        fitBtn.fireEvent('click');
        expect(stage.classList.contains('is-actual-size')).toBe(true);
        expect(fitBtn.getAttribute('aria-pressed')).toBe('true');

        // Navigating to the video hides the toggle and resets actual-size
        // — a new file's own dimensions make the old choice meaningless.
        sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
        expect(fitBtn.hidden).toBe(true);
        expect(stage.classList.contains('is-actual-size')).toBe(false);
    });

    it('reflects the browser fullscreenchange event on the fullscreen button', () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0);
        const root = findByClassName(sandbox.document.body, 'lightbox');
        const fullscreenBtn = findByClassName(root, 'lightbox-action-btn lightbox-fullscreen');
        expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('false');

        // Simulates the browser actually entering fullscreen on root
        // (requestFullscreen isn't implemented in this stub DOM) — the
        // meaningful logic under test is the fullscreenchange listener
        // reacting to that, not the Fullscreen API call itself.
        sandbox.document.fullscreenElement = root;
        sandbox.document.fireEvent('fullscreenchange');

        expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('true');
        expect(fullscreenBtn.getAttribute('aria-label')).toBe('Exit fullscreen');

        sandbox.document.fullscreenElement = null;
        sandbox.document.fireEvent('fullscreenchange');
        expect(fullscreenBtn.getAttribute('aria-pressed')).toBe('false');
        expect(fullscreenBtn.getAttribute('aria-label')).toBe('Fullscreen');
    });

    it('announces the current item through a live region on open and navigate', () => {
        const sandbox = setUp();
        sandbox.window.openLightbox(makeFiles(), 0);
        const root = findByClassName(sandbox.document.body, 'lightbox');
        const liveRegion = findByClassName(root, 'sr-only');

        expect(liveRegion.getAttribute('aria-live')).toBe('polite');
        expect(liveRegion.textContent).toBe('Image 1 of 2: a.jpg');

        sandbox.document.fireEvent('keydown', { key: 'ArrowRight' });
        expect(liveRegion.textContent).toBe('Video 2 of 2: b.mp4');
    });
});
