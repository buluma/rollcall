'use strict';

// public/app.js and public/photos-tab.js are plain browser <script>s — see
// tests/helpers/browserStub.js's own top-of-file comment for why this runs
// against a stub DOM rather than real jsdom.
//
// Covers the Library tab's "Date"/"Grid" layout select (#media-view): the
// default "Date" mode groups mediaRows with a header before each new day
// (buildMediaRows()'s mediaDayKey() gate), while "Grid" flattens the same
// files into rows with no headers at all — the option person.js's own
// per-person gallery already had (#person-media-view) that the Library tab
// was missing.

const { buildDomSandbox, loadScripts, createFetchController } = require('./helpers/browserStub');

const MEDIA_LIST_URL = '/api/media/media-list?limit=60&offset=0&search=';

function setUpAppPage() {
  const { fetchStub, resolveFetch } = createFetchController([MEDIA_LIST_URL]);
  const { sandbox, elements } = buildDomSandbox('index.html', { fetch: fetchStub });
  loadScripts(
    sandbox,
    'common.js',
    'lightbox.js',
    'app.js',
    'photos-tab.js',
    'overview-tab.js',
    'command-palette.js',
    'shortcuts-cheatsheet.js',
  );
  return { sandbox, elements, resolveFetch };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const file = (url, createdAt) => ({ url, type: 'image', createdAt });

describe('Library tab media-view layout (Date vs Grid)', () => {
  it('groups files under a date header by default, and drops every header once Grid is selected', async () => {
    const { elements, resolveFetch } = setUpAppPage();
    await flush(); // init()'s own refreshMedia() call fires here

    const dayA = 1790000000; // two files, same day
    const dayB = 1789900000; // one file, an earlier day
    resolveFetch(MEDIA_LIST_URL, {
      files: [
        file('/media-files/a1.jpg', dayA),
        file('/media-files/a2.jpg', dayA),
        file('/media-files/b1.jpg', dayB),
      ],
      total: 3,
      vaultCounts: { vaulted: 0, unvaulted: 3 },
    });
    await flush();
    await flush();

    const headerCount = () =>
      elements['media-grid'].children.filter((child) => child.className === 'media-date-header')
        .length;
    const cardCount = () =>
      elements['media-grid'].children.filter((child) => child.className === 'media-card').length;

    // Default is "date" — a header precedes each new day's files.
    expect(elements['media-view'].value).toBe('date');
    expect(headerCount()).toBe(2);
    expect(cardCount()).toBe(3);

    // Switching to "grid" must flatten the same files with zero headers,
    // through the real change handler — not by calling an internal
    // function directly.
    elements['media-view'].value = 'grid';
    elements['media-view'].fireEvent('change');

    expect(headerCount()).toBe(0);
    expect(cardCount()).toBe(3);
  });
});
