'use strict';

// public/app.js is a plain browser <script> — see
// tests/helpers/browserStub.js's own top-of-file comment for why this runs
// against a stub DOM rather than real jsdom.
//
// Covers init()'s ?url= handling: the TikTok "Send to Rollcall" userscript
// navigates the browser to Rollcall with the post URL in the query string
// instead of POSTing directly (a cross-origin GM_xmlhttpRequest call would
// need its own auth token wired up; landing on Rollcall's own already-
// authenticated page and letting IT fire the request needs none of that).
// init() must fire the same /tiktok/download call the manual "paste a URL"
// box makes, strip ?url= from the address bar so a later page refresh
// doesn't silently re-download the same post, and refresh the media grid
// on success.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

const TIKTOK_URL = 'https://www.tiktok.com/@someone/video/123';

function setUpAppPage({ search, downloadResult, downloadError } = {}) {
  const calls = [];
  const replaceStateCalls = [];
  const { sandbox, elements } = buildDomSandbox('index.html', {
    fetch: (url, options = {}) => {
      calls.push({ url, options });
      if (url === '/tiktok/download') {
        if (downloadError) return Promise.reject(downloadError);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => downloadResult ?? { files: ['a.mp4'] },
        });
      }
      let body = {};
      if (url.startsWith('/api/media/media-list')) body = { files: [], total: 0 };
      else if (url === '/api/media/tags') body = { tags: [] };
      else if (url === '/api/media/face-coverage') body = { indexed: [], detected: [] };
      return Promise.resolve({ ok: true, status: 200, json: async () => body });
    },
    window: {
      location: { search, href: `http://localhost/${search}` },
      history: { replaceState: (...args) => replaceStateCalls.push(args) },
    },
  });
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
  return { sandbox, elements, calls, replaceStateCalls };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('app.js init() ?url= TikTok import', () => {
  it('downloads the post carried in ?url=, strips it from the address bar, and refreshes the grid', async () => {
    const search = `?tab=photos&url=${encodeURIComponent(TIKTOK_URL)}`;
    const { calls, replaceStateCalls } = setUpAppPage({ search });
    await flush();
    await flush();

    const downloadCall = calls.find((c) => c.url === '/tiktok/download');
    expect(downloadCall).toBeDefined();
    expect(JSON.parse(downloadCall.options.body)).toEqual({ url: TIKTOK_URL });

    // ?url= must be gone from what gets pushed to the address bar, so a
    // later refresh doesn't silently redo the same download.
    expect(replaceStateCalls).toHaveLength(1);
    const [, , cleanUrl] = replaceStateCalls[0];
    expect(String(cleanUrl)).not.toContain('url=');
    expect(String(cleanUrl)).toContain('tab=photos');

    // Success re-fetches the media grid so the just-downloaded file shows up
    // without a manual reload.
    const mediaListCalls = calls.filter((c) => c.url.startsWith('/api/media/media-list'));
    expect(mediaListCalls.length).toBeGreaterThan(1);
  });

  it('does nothing extra when ?url= is absent', async () => {
    const { calls } = setUpAppPage({ search: '?tab=photos' });
    await flush();
    await flush();

    expect(calls.some((c) => c.url === '/tiktok/download')).toBe(false);
  });

  it('surfaces a failed import without throwing', async () => {
    const search = `?tab=photos&url=${encodeURIComponent(TIKTOK_URL)}`;
    const { calls } = setUpAppPage({ search, downloadError: new Error('storage_error: boom') });
    await flush();
    await flush();

    expect(calls.some((c) => c.url === '/tiktok/download')).toBe(true);
  });
});
