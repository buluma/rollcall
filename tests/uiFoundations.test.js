'use strict';

const fs = require('fs');
const path = require('path');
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
    else if (url.startsWith('/api/media/media-list')) {
        body = { files: [{ url: '/media-files/example.jpg', type: 'image' }], total: 1 };
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => body });
}

function findDescendantByClass(root, className) {
    if (root.className === className) return root;
    for (const child of root.children || []) {
        const match = findDescendantByClass(child, className);
        if (match) return match;
    }
    return null;
}

describe('P0 UI foundations', () => {
    test('moves detailed sidecar diagnostics out of the workspace header', () => {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
        expect(html).toContain('id="system-status-details"');
        expect(html).toContain('id="status-bar"');
        expect(html).not.toMatch(/<div class="main-content"[^>]*>\s*<header>/);
    });

    test('shared media card exposes consistent open, selection, and favorite states', async () => {
        const { sandbox } = buildDomSandbox('index.html');
        loadScripts(sandbox, 'common.js');
        const file = { url: '/media-files/example.jpg', type: 'image' };
        let selected = false;
        let favorite = false;
        const onOpen = jest.fn();

        const card = sandbox.buildMediaCard(file, {
            onOpen,
            selection: {
                enabled: true,
                isSelected: () => selected,
                onToggle: () => (selected = !selected),
            },
            favorite: {
                isFavorite: () => favorite,
                onToggle: async () => {
                    favorite = !favorite;
                },
            },
        });

        expect(card.tagName).toBe('ARTICLE');
        expect(card.children).toHaveLength(3);

        // Checkbox is a sibling of the role="button" thumb, not nested
        // inside it — a nested native control would be invisible to the
        // accessibility tree.
        const thumbWrap = card.children[0];
        const checkbox = thumbWrap.children[0];
        const thumb = thumbWrap.children[1];
        expect(thumb.getAttribute('aria-label')).toMatch(/^Select /);
        expect(checkbox.checked).toBe(false);
        checkbox.fireEvent('change');
        expect(checkbox.checked).toBe(true);

        const favoriteButton = card.children[1].children[0];
        expect(favoriteButton.getAttribute('aria-pressed')).toBe('false');
        favoriteButton.fireEvent('click');
        await flush();
        expect(favoriteButton.getAttribute('aria-pressed')).toBe('true');

        selected = false;
        thumb.fireEvent('click');
        expect(checkbox.checked).toBe(true);
        expect(onOpen).not.toHaveBeenCalled();
    });

    test('thumbnail label reads "Open" when selection mode is off', () => {
        const { sandbox } = buildDomSandbox('index.html');
        loadScripts(sandbox, 'common.js');
        const file = { url: '/media-files/example.jpg', type: 'image' };

        const card = sandbox.buildMediaCard(file, {});
        const thumb = card.children[0].children[0];
        expect(thumb.getAttribute('aria-label')).toMatch(/^Open image /);
    });

    test('Favorites cards do not expose a permanent delete button', () => {
        const { sandbox } = buildDomSandbox('index.html', { fetch: successfulFetch });
        loadScripts(
            sandbox,
            'common.js',
            'lightbox.js',
            'app.js',
            'favorites-tab.js',
            'overview-tab.js',
        );

        const card = sandbox.renderFavMediaCard({
            url: '/media-files/favorite.jpg',
            type: 'image',
        });

        expect(findDescendantByClass(card, 'media-delete-btn')).toBeNull();
        expect(findDescendantByClass(card, 'fav-btn')).not.toBeNull();
    });

    test('Overview play control exposes paused and playing states', async () => {
        const { sandbox, elements } = buildDomSandbox('index.html', { fetch: successfulFetch });
        elements['overview-video'].pause = jest.fn();
        elements['overview-video'].play = jest.fn().mockResolvedValue(undefined);
        loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'overview-tab.js');
        sandbox.switchTab('overview');
        await flush();
        await flush();

        const playButton = elements['overview-play-btn'];
        expect(playButton.getAttribute('aria-pressed')).toBe('true');
        expect(playButton.getAttribute('aria-label')).toBe('Pause slideshow');

        playButton.fireEvent('click');
        expect(playButton.getAttribute('aria-pressed')).toBe('false');
        expect(playButton.getAttribute('aria-label')).toBe('Play slideshow');

        playButton.fireEvent('click');
        expect(playButton.getAttribute('aria-pressed')).toBe('true');
        expect(playButton.getAttribute('aria-label')).toBe('Pause slideshow');
    });

    test('focus ring meets non-text contrast against the card background', () => {
        const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');
        // #60a5fa was only 2.54:1 against --card-bg (#fff), below the 3:1
        // WCAG non-text contrast minimum; #2563eb is 5.17:1.
        expect(css).toContain('--focus-ring: #2563eb');
    });

    test('back-to-top control appears after scrolling and returns smoothly', () => {
        const scrollTo = jest.fn();
        const { sandbox, elements } = buildDomSandbox('index.html', {
            window: { scrollTo },
        });
        loadScripts(sandbox, 'common.js');

        const button = elements['back-to-top'];
        expect(button.hidden).toBe(true);

        sandbox.window.scrollY = 500;
        sandbox.window.fireEvent('scroll');
        expect(button.hidden).toBe(false);

        button.fireEvent('click');
        expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });

        sandbox.window.scrollY = 0;
        sandbox.window.fireEvent('scroll');
        expect(button.hidden).toBe(true);
    });

    test('collapsed sidebar still exposes system status as text', async () => {
        const { sandbox, elements } = buildDomSandbox('index.html', { fetch: successfulFetch });
        loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'overview-tab.js');
        await flush();
        await flush();

        expect(elements['system-status-details'].dataset.state).toBe('healthy');
        expect(elements['system-status-text'].textContent).toBe('healthy');
    });

    test('People grid checkbox uses plain-language copy', () => {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
        expect(html).toContain('Hide people with only one match');
        expect(html).not.toContain('Hide single-face persons');
    });

    test('person card groups face count, confidence, and overflow in one footer', () => {
        const { sandbox } = buildDomSandbox('index.html', { fetch: successfulFetch });
        loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'overview-tab.js');

        const card = sandbox.renderPersonCard({
            id: 'p1',
            name: 'Alex',
            count: 3,
            confidence: 0.82,
            faceUrl: '/media-files/alex.jpg',
        });

        const footer = findDescendantByClass(card, 'person-card-footer');
        expect(footer).not.toBeNull();
        const meta = findDescendantByClass(footer, 'person-meta');
        expect(meta.children[0].textContent).toBe('3 faces');
        const confidenceEl = meta.children[1];
        expect(confidenceEl.textContent).toBe('confidence 82%');
        expect(confidenceEl.title.length).toBeGreaterThan(0);
        expect(findDescendantByClass(footer, 'person-more-btn')).not.toBeNull();
    });

    test('lightbox metadata offsets derive from one panel-width token', () => {
        const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');
        expect(css).toContain('--lightbox-meta-width: 360px');
        expect(css).toContain('right: var(--lightbox-meta-width)');
        expect(css).toContain(
            'right: calc(var(--lightbox-meta-width) + var(--lightbox-control-offset))',
        );
        expect(css).not.toContain('right: 376px');
        expect(css).not.toContain('margin-left: -180px');
    });
});
