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
      'photos-tab.js',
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

  test('switching tabs keeps the address bar on the visible tab', async () => {
    const replaceState = jest.fn();
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: successfulFetch,
      window: { location: { search: '', pathname: '/' }, history: { replaceState } },
    });
    elements['overview-video'].pause = jest.fn();
    elements['overview-video'].play = jest.fn().mockResolvedValue(undefined);
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');

    await sandbox.switchTab('overview');
    expect(sandbox.window.location.href).toBe('/overview');
    await sandbox.switchTab('people');
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/?tab=people');
  });

  test('Overview play control exposes paused and playing states', async () => {
    const { sandbox, elements } = buildDomSandbox('index.html', { fetch: successfulFetch });
    elements['overview-video'].pause = jest.fn();
    elements['overview-video'].play = jest.fn().mockResolvedValue(undefined);
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');
    vm.runInContext("activeTab = 'overview'; startOverview()", sandbox);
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
    // WCAG non-text contrast minimum; #dc2626 is 4.83:1.
    expect(css).toContain('--focus-ring: #dc2626');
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
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');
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
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');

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
    expect(confidenceEl.textContent).toBe('similarity 82%');
    expect(confidenceEl.title.length).toBeGreaterThan(0);
    expect(findDescendantByClass(footer, 'person-more-btn')).not.toBeNull();
  });

  test('media caption drops hashtags already shown as chips', () => {
    const { sandbox } = buildDomSandbox('index.html', { fetch: successfulFetch });
    loadScripts(sandbox, 'common.js');
    const render = (description) => {
      const wrapper = sandbox.document.createElement('div');
      wrapper.appendChild(sandbox.renderMediaCardMeta({ description }));
      return wrapper;
    };

    const mixed = render('happy Monday 😊 #tiktokkenya #goviral');
    const desc = findDescendantByClass(mixed, 'media-description');
    expect(desc.textContent).toBe('happy Monday 😊');
    expect(desc.title).toBe('happy Monday 😊 #tiktokkenya #goviral');
    expect(findDescendantByClass(mixed, 'media-tags').children.length).toBe(2);

    const tagsOnly = render('#tiktokkenya #goviral');
    expect(findDescendantByClass(tagsOnly, 'media-description')).toBeNull();
    expect(findDescendantByClass(tagsOnly, 'media-tags').children.length).toBe(2);
  });

  test('hashtag albums show covers and tuck generic tags into a collapsed group', async () => {
    const tags = [
      { tag: '#OOTD', count: 5, generic: false, coverUrl: '/media-files/ootd.jpg' },
      { tag: '#fyp', count: 9, generic: true, coverUrl: '/media-files/fyp.jpg' },
      { tag: '#viral', count: 3, generic: true },
    ];
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) =>
        url === '/api/media/tags'
          ? Promise.resolve({ ok: true, status: 200, json: async () => ({ tags }) })
          : successfulFetch(url),
    });
    loadScripts(
      sandbox,
      'common.js',
      'lightbox.js',
      'app.js',
      'photos-tab.js',
      'overview-tab.js',
      'albums-tab.js',
    );
    await sandbox.loadAlbums();

    const main = elements['albums-grid'].children;
    expect(main.map((card) => card.title)).toEqual(['#OOTD']);
    const cover = findDescendantByClass(main[0], 'album-cover');
    expect(cover.src).toBe('/api/media/thumb/ootd.jpg?full=1');

    expect(elements['generic-albums'].hidden).toBe(false);
    expect(elements['generic-albums'].open).toBeFalsy();
    expect(elements['generic-albums-summary'].textContent).toBe('Generic tags (2)');
    expect(elements['generic-albums-grid'].children).toHaveLength(0);
    elements['generic-albums'].open = true;
    elements['generic-albums'].fireEvent('toggle');
    const generic = elements['generic-albums-grid'].children;
    expect(generic.map((card) => card.title)).toEqual(['#fyp', '#viral']);
    expect(findDescendantByClass(generic[1], 'album-cover')).toBeNull();
  });

  test('sorting and searching albums reuse the loaded results', async () => {
    let requests = 0;
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) => {
        if (url === '/api/media/tags' || url.startsWith('/api/media/collections?withCounts='))
          requests++;
        return url === '/api/media/tags'
          ? Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                tags: [
                  { tag: '#z', count: 3 },
                  { tag: '#a', count: 1 },
                ],
              }),
            })
          : successfulFetch(url);
      },
    });
    loadScripts(
      sandbox,
      'common.js',
      'lightbox.js',
      'app.js',
      'photos-tab.js',
      'overview-tab.js',
      'albums-tab.js',
    );
    await sandbox.loadAlbums();
    const before = requests;
    elements['album-sort'].value = 'name';
    elements['album-sort'].fireEvent('change');
    expect(elements['albums-grid'].children.map((card) => card.title)).toEqual(['#a', '#z']);
    elements['album-search'].value = '#z';
    sandbox.renderAlbums();
    expect(elements['albums-grid'].children.map((card) => card.title)).toEqual(['#z']);
    expect(requests).toBe(before);
    await sandbox.loadAlbums();
    expect(requests).toBe(before + 2);
  });

  test('loads album cards in batches and searches the full result set', async () => {
    const tags = Array.from({ length: 23 }, (_, i) => ({
      tag: `#tag${String(i).padStart(2, '0')}`,
      count: 100 - i,
      generic: false,
    }));
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) =>
        url === '/api/media/tags'
          ? Promise.resolve({ ok: true, status: 200, json: async () => ({ tags }) })
          : successfulFetch(url),
    });
    loadScripts(
      sandbox,
      'common.js',
      'lightbox.js',
      'app.js',
      'photos-tab.js',
      'overview-tab.js',
      'albums-tab.js',
    );
    await sandbox.loadAlbums();
    expect(elements['albums-grid'].children).toHaveLength(10);
    expect(elements['album-result-count'].textContent).toBe('23 hashtag albums');
    expect(elements['albums-more'].hidden).toBe(false);
    const first = elements['albums-grid'].children[0];
    elements['albums-more'].fireEvent('click');
    expect(elements['albums-grid'].children).toHaveLength(20);
    expect(elements['albums-grid'].children[0]).toBe(first);
    elements['albums-more'].fireEvent('click');
    expect(elements['albums-grid'].children).toHaveLength(23);
    expect(elements['albums-more'].hidden).toBe(true);
    elements['album-search'].value = '#tag22';
    sandbox.renderAlbums();
    expect(elements['albums-grid'].children.map((card) => card.title)).toEqual(['#tag22']);
    expect(elements['albums-more'].hidden).toBe(true);
  });

  test('generic albums load on expansion and are paginated', async () => {
    const tags = Array.from({ length: 12 }, (_, i) => ({
      tag: `#generic${i}`,
      count: 20 - i,
      generic: true,
    }));
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) =>
        url === '/api/media/tags'
          ? Promise.resolve({ ok: true, status: 200, json: async () => ({ tags }) })
          : successfulFetch(url),
    });
    loadScripts(
      sandbox,
      'common.js',
      'lightbox.js',
      'app.js',
      'photos-tab.js',
      'overview-tab.js',
      'albums-tab.js',
    );
    await sandbox.loadAlbums();
    expect(elements['generic-albums-grid'].children).toHaveLength(0);
    elements['generic-albums'].open = true;
    elements['generic-albums'].fireEvent('toggle');
    expect(elements['generic-albums-grid'].children).toHaveLength(10);
    expect(elements['generic-albums-more'].hidden).toBe(false);
    elements['generic-albums-more'].fireEvent('click');
    expect(elements['generic-albums-grid'].children).toHaveLength(12);
    expect(elements['generic-albums-more'].hidden).toBe(true);
  });

  test('album crop fits a face group and falls back when it cannot fit', () => {
    const { sandbox } = buildDomSandbox('index.html', { fetch: successfulFetch });
    loadScripts(
      sandbox,
      'common.js',
      'lightbox.js',
      'app.js',
      'photos-tab.js',
      'overview-tab.js',
      'albums-tab.js',
    );
    const size = { width: 400, height: 600 };
    const face = { x: 140, y: 80, w: 80, h: 90 };
    expect(sandbox.albumCoverPosition([face], size)).toMatch(/% .*%/);
    expect(sandbox.albumCoverPosition([face, { x: 240, y: 80, w: 80, h: 90 }], size)).toMatch(
      /% .*%/,
    );
    expect(sandbox.albumCoverPosition([face, { x: 140, y: 420, w: 80, h: 90 }], size)).toBeNull();
    expect(sandbox.albumCoverPosition([face, { x: -5, y: 100, w: 50, h: 50 }], size)).toBeNull();
    expect(sandbox.albumCoverPosition([{ ...face, y: 1 }], size)).toBeNull();
  });

  test('person card shows no similarity for a single face', () => {
    const { sandbox } = buildDomSandbox('index.html', { fetch: successfulFetch });
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'photos-tab.js', 'overview-tab.js');

    const card = sandbox.renderPersonCard({
      id: 'p1',
      name: 'Person 1',
      count: 1,
      confidence: 0,
      faceUrl: '/media-files/p1.jpg',
    });

    const meta = findDescendantByClass(card, 'person-meta');
    expect(meta.children[1].textContent).toBe('similarity —');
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
