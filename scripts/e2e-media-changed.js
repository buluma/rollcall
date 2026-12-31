'use strict';
const assert = require('assert');

// Every page that deletes or downloads media must announce it, so the sidebar
// (storage, review badge) and any other mounted views refresh. Once its initial
// storage fetch begins, a fresh storage-stats request is the observable signal.
// On People, that initial fetch waits for the grid or the deferral deadline.
async function runMediaChangedScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const counts = {};
    page.on('request', (request) => {
      const url = new URL(request.url());
      // media-list?limit=1 is the coverage summary; count page loads apart.
      const key =
        url.pathname === '/api/media/media-list' && url.searchParams.get('limit') !== '1'
          ? 'media-list page'
          : url.pathname;
      counts[key] = (counts[key] || 0) + 1;
    });
    page.on('dialog', (dialog) => dialog.accept());
    // Deletes are mocked so later scenarios keep the fixture files.
    await page.route('**/api/media/media', (route) =>
      route.request().method() === 'DELETE'
        ? route.fulfill({ json: { ok: true } })
        : route.continue(),
    );
    await page.route('**/api/media/batch', (route) => {
      const { urls } = route.request().postDataJSON();
      return route.fulfill({ json: { ok: true, results: urls.map((url) => ({ url, ok: true })) } });
    });

    async function open(url) {
      await page.goto(`${baseUrl}${url}`);
      await page.waitForLoadState('networkidle');
    }
    async function expectAnnounced(label, action, extraPath) {
      const before = { ...counts };
      const grew = (path) => (counts[path] || 0) > (before[path] || 0);
      await action();
      // waitForLoadState('networkidle') resolves at once on a loaded page, so
      // poll for the announcement, then let any follow-up reloads land.
      for (let waited = 0; !grew('/api/media/storage-stats') && waited < 10000; waited += 100) {
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(1000);
      assert.ok(
        grew('/api/media/storage-stats'),
        `${label} should announce the media change; requests: ${JSON.stringify(
          Object.fromEntries(
            Object.keys(counts)
              .filter(grew)
              .map((path) => [path, counts[path] - (before[path] || 0)]),
          ),
        )}`,
      );
      if (extraPath) assert.ok(grew(extraPath), `${label} should also refresh ${extraPath}`);
      return (path) => (counts[path] || 0) - (before[path] || 0);
    }
    const viewerDelete = async (name) => {
      await page.getByRole('button', { name }).click();
      await page.getByRole('button', { name: 'Delete media' }).click();
    };

    // Library: announces, but reloads its own list only once.
    await open('/library');
    const libraryDelta = await expectAnnounced('Library delete', () =>
      viewerDelete('Open image first.jpg'),
    );
    assert.equal(libraryDelta('media-list page'), 1, 'Library should not reload twice');

    // Favorites.
    await page.route(/media-list\?.*favoritesOnly=true/, (route) =>
      route.fulfill({
        json: { files: [{ url: '/media-files/first.jpg', type: 'image' }], total: 1 },
      }),
    );
    await open('/favorites');
    const favoritesDelta = await expectAnnounced('Favorites delete', () =>
      viewerDelete('Open image first.jpg'),
    );
    assert.equal(favoritesDelta('media-list page'), 1, 'Favorites should not reload twice');

    // Duplicates.
    await page.route('**/api/media/duplicates/status', (route) =>
      route.fulfill({
        json: {
          state: 'complete',
          total: 2,
          scannedAt: 'fixture',
          groups: [
            {
              id: 'exact',
              files: [
                {
                  url: '/media-files/first.jpg',
                  type: 'image',
                  matchType: 'exact',
                  similarity: 100,
                },
                {
                  url: '/media-files/second.jpg',
                  type: 'image',
                  matchType: 'exact',
                  similarity: 100,
                },
              ],
            },
          ],
        },
      }),
    );
    await open('/duplicates');
    await expectAnnounced('Duplicates delete', () =>
      page.getByRole('button', { name: 'Delete selected' }).click(),
    );

    // Review inbox: the review badge depends on the inbox too. Earlier
    // scenarios review the fixture arrivals, so serve one unreviewed item.
    await page.route('**/api/media/media-list?*', (route) =>
      new URL(route.request().url()).searchParams.has('inbox')
        ? route.fulfill({
            json: { files: [{ url: '/media-files/second.jpg', type: 'image' }], total: 1 },
          })
        : route.continue(),
    );
    await open('/review?queue=inbox');
    await expectAnnounced(
      'Inbox delete',
      () => viewerDelete('Open second.jpg'),
      '/api/sidebar-counts',
    );

    // Person page.
    await page.route('**/api/media/persons/p1?*', (route) =>
      route.fulfill({
        json: {
          id: 'p1',
          name: 'Alice',
          faces: [],
          files: [{ url: '/media-files/first.jpg', type: 'image' }],
          total: 1,
          tags: [],
        },
      }),
    );
    await open('/person/p1');
    await expectAnnounced('Person page delete', () => viewerDelete('Open image first.jpg'));

    // Following: a profile download that fetched new media.
    await page.route('**/tiktok/following?*', (route) =>
      route.fulfill({
        json: {
          username: 'owner',
          total: 1,
          hasMore: false,
          users: [{ uniqueId: 'bob', nickname: 'Bob', inLibrary: false }],
        },
      }),
    );
    await page.route('**/tiktok/download-profile', (route) =>
      route.fulfill({ json: { downloaded: 2, skipped: 0, failed: [] } }),
    );
    await open('/following');
    await expectAnnounced('Following download', () =>
      page.getByRole('button', { name: 'Download profile' }).click(),
    );
  } finally {
    await context.close();
  }
}
module.exports = { runMediaChangedScenarios };
