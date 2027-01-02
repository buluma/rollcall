'use strict';
/* global document, window */
const assert = require('assert');

const MB = 1024 * 1024;

// RC-174: Library, Vault, Favorites and smart albums sort and filter by size.
async function runSizeFilterScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const pills = (id) => page.locator(`#${id} .active-filter-pill`).allTextContents();
    const waitForQuery = (expected) => page.waitForURL((url) => url.search === expected);
    const openFilters = async () => {
      if (await page.locator('#library-panel-0').isHidden())
        await page.locator('summary[aria-controls="library-panel-0"]').click();
    };
    const sizes = page.getByRole('group', { name: 'File size' });
    const first = page.getByRole('button', { name: 'Open image first.jpg' });
    const headers = page.locator('.media-date-header');

    // Library, on the real server: both fixture files are far below 1 MB.
    await page.goto(`${baseUrl}/library`);
    await first.waitFor();
    assert.ok((await headers.count()) > 0, 'the Library groups by date at first');
    assert.equal(await page.locator('.media-card-meta', { hasText: /\d B/ }).count(), 0);
    await openFilters();
    await sizes.getByRole('button', { name: 'Below 1 MB' }).click();
    await waitForQuery('?maxMb=1');
    await page
      .getByText(/^Photo · .* · \d+ B$/)
      .first()
      .waitFor();
    assert.deepEqual(await pills('library-active-filters'), ['Below 1 MB×']);
    await sizes.getByRole('button', { name: 'Above 100 MB' }).click();
    await waitForQuery('?minMb=100');
    await first.waitFor({ state: 'detached' });

    // Typed the wrong way round, and remembered after a reload.
    await sizes.getByLabel('Largest size in MB').fill('0');
    await sizes.getByLabel('Largest size in MB').press('Enter');
    await waitForQuery('?minMb=0&maxMb=100');
    await first.waitFor();
    await page.locator('#media-sort').selectOption('size-desc');
    await waitForQuery('?minMb=0&maxMb=100&sort=size-desc');
    await page.waitForFunction(() => !document.querySelector('.media-date-header'));
    await page.reload();
    await first.waitFor();
    assert.deepEqual(await pills('library-active-filters'), ['Above 0 MB×', 'Below 100 MB×']);
    assert.equal(await page.locator('#media-sort').inputValue(), 'size-desc');
    await page.goto(
      `${baseUrl}/library?minMb=100&reveal=${encodeURIComponent('/media-files/first.jpg')}`,
    );
    await waitForQuery('?search=first.jpg&sort=size-desc');
    await first.waitFor();

    // A collection keeps the size, and the album form can change it.
    page.on('dialog', (dialog) => dialog.accept('Small ones'));
    await page.goto(`${baseUrl}/library?maxMb=1&sort=size-asc`);
    await first.waitFor();
    await page.locator('summary[aria-controls="library-panel-2"]').click();
    await page.getByRole('button', { name: 'Save these filters' }).click();
    await page.getByText('Collection saved.').waitFor();
    await page.goto(`${baseUrl}/albums`);
    const album = page.locator('.smart-album-card').filter({ hasText: 'Small ones' });
    await album.getByText('Library · Below 1 MB').waitFor();
    await album.getByText('2 items').waitFor();
    await album.getByRole('button', { name: 'Edit' }).click();
    assert.equal(await page.getByLabel('Below (MB)').inputValue(), '1');
    assert.equal(await page.locator('#smart-album-sort').inputValue(), 'size-asc');
    await page.getByLabel('Above (MB)').fill('0.5');
    await page.getByRole('button', { name: 'Save album' }).click();
    await album.getByText('Library · Above 0.5 MB · Below 1 MB').waitFor();
    await album.getByText('0 items').waitFor();
    await album.getByRole('button', { name: 'Open Small ones' }).click();
    await page.waitForURL(/albums\/browse\?collection=[^&]+$/);
    await page.getByRole('heading', { name: 'Small ones' }).waitFor();
    assert.equal(await page.locator('#media-sort').inputValue(), 'size-asc');
    // The albums themselves sort by what they take up, and then say how much.
    await page.route('**/api/media/collections?*', (route) =>
      route.fulfill({
        json: {
          collections: ['Few big', 'Many small', 'In the Vault'].map((name, i) => ({
            id: `c${i}`,
            name,
            filters: { vault: i === 2 ? 'vaulted' : 'unvaulted' },
          })),
          counts: { c0: 2, c1: 9, c2: null },
          recentOrders: {},
          sizes: { c0: 300 * MB, c1: 4 * MB, c2: null },
        },
      }),
    );
    await page.route('**/api/media/tags?albumBrowse=1', (route) =>
      route.fulfill({
        json: {
          tags: [
            { tag: '#many', count: 9, totalSize: MB },
            { tag: '#huge', count: 1, totalSize: 2048 * MB },
            { tag: '#unknown', count: 3 },
          ],
        },
      }),
    );
    const names = (selector) => page.locator(`${selector} h3`).allTextContents();
    const albumUrl = page.url();
    await page.goto(`${baseUrl}/albums`);
    await page.getByRole('heading', { name: 'Few big' }).waitFor();
    assert.deepEqual(await names('#smart-albums-grid'), ['Many small', 'Few big', 'In the Vault']);
    assert.equal(await page.getByText('2 items · 300.0 MB').count(), 0);
    await page.locator('#album-sort').selectOption('size');
    await page.getByText('2 items · 300.0 MB').waitFor();
    await page.getByText('1 item · 2.0 GB').waitFor();
    assert.deepEqual(await names('#smart-albums-grid'), ['Few big', 'Many small', 'In the Vault']);
    assert.deepEqual(await names('#albums-grid'), ['#huge', '#many', '#unknown']);
    await page.getByText('Unlock Vault to see items', { exact: true }).waitFor();
    await page.unroute('**/api/media/collections?*');
    await page.unroute('**/api/media/tags?albumBrowse=1');
    await page.goto(albumUrl);
    await first.waitFor({ state: 'detached' });

    // A temporary size filter leaves the saved size bounds in place.
    await openFilters();
    await sizes.getByRole('button', { name: 'Below 1 MB' }).click();
    await waitForQuery(new URL(albumUrl).search + '&filter-maxMb=1');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await waitForQuery(new URL(albumUrl).search);
    await page.getByText('No media in this album.').waitFor();
    await page.goto(`${baseUrl}/albums`);
    await album.getByRole('button', { name: 'Edit' }).click();
    await page.locator('#smart-album-vault').selectOption('');
    await page.getByRole('button', { name: 'Save album' }).click();
    await album.getByText('Above 0.5 MB · Below 1 MB', { exact: true }).waitFor();
    const mixed = page.waitForRequest(
      (request) =>
        request.url().includes('/media-list?') && request.url().includes('albumBrowse=1'),
    );
    await album.getByRole('button', { name: 'Open Small ones' }).click();
    assert.equal(new URL((await mixed).url()).searchParams.has('vault'), false);
    await page.waitForURL(/albums\/browse\?collection=[^&]+$/);
    await page.getByText('No media in this album.').waitFor();
    await page.goto(`${baseUrl}/albums`);
    await album.getByRole('button', { name: 'Delete' }).click();
    await album.waitFor({ state: 'detached' });

    // A stale link or a failed lookup must never request the entire gallery.
    const unexpected = [];
    const recordGallery = (request) => {
      if (request.url().includes('/media-list?')) unexpected.push(request.url());
    };
    page.on('request', recordGallery);
    for (const status of [200, 500]) {
      await page.route('**/api/media/collections', (route) =>
        route.fulfill({
          status,
          json: status === 200 ? { collections: [] } : { error: 'offline' },
        }),
      );
      await page.goto(`${baseUrl}/albums/browse?collection=missing`);
      if (status === 500) {
        await page.getByText('Could not load smart albums.').waitFor();
        await page.route('**/api/media/collections', (route) =>
          route.fulfill({ json: { collections: [] } }),
        );
        await page.getByRole('button', { name: 'Try again' }).click();
      }
      await page.getByText('This smart album is unavailable.').waitFor({ timeout: 4000 });
      await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
      await page.unroute('**/api/media/collections');
    }
    page.off('request', recordGallery);
    assert.deepEqual(unexpected, []);

    await page.goto(`${baseUrl}/library?collection=missing`);
    await page.getByText('This smart album is unavailable.').waitFor();
    await page.getByRole('link', { name: 'Library', exact: true }).click();
    await page.locator('#media-select-toggle').waitFor({ timeout: 4000 });
    await page.goBack();
    await page.getByText('This smart album is unavailable.').waitFor({ timeout: 4000 });

    // Favorites ask the server for sizes too.
    const favorite = (name, size, type = 'image') => ({
      url: `/media-files/fav-${name}.jpg`,
      type,
      createdAt: 1735689600,
      ...(size !== null && { size: size * MB }),
    });
    const media = [
      favorite('small', 0.5),
      favorite('lost', null),
      favorite('big', 80, 'video'),
      favorite('mid', 20),
    ];
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
    await page.route(/\/(api\/media\/thumb|media-files)\/fav-/, (route) =>
      route.fulfill({ contentType: 'image/svg+xml', body: svg }),
    );
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: media.map(({ url }) => url) } }),
    );
    await page.route(/media-list\?.*favoritesOnly=true/, (route) => {
      const { searchParams } = new URL(route.request().url());
      const min = Number(searchParams.get('minSize') || 0);
      const type = searchParams.get('type');
      const files = media.filter(
        (file) => (!min || file.size >= min) && (!type || file.type === type),
      );
      if (searchParams.get('sort') === 'size-desc') {
        files.sort((a, b) => (b.size || 0) - (a.size || 0));
      }
      return route.fulfill({ json: { files, total: files.length } });
    });
    const shown = async () =>
      (
        await page
          .locator('#media-grid .media-card')
          .evaluateAll((cards) => cards.map((card) => card.dataset.url))
      ).map((url) => url.replace('/media-files/fav-', '').replace('.jpg', ''));
    await page.goto(`${baseUrl}/favorites`);
    await page.getByText('Showing 4 ·').waitFor();
    assert.equal(await page.getByText('80.0 MB').count(), 0);
    await openFilters();
    await page.locator('#media-sort').selectOption('size-desc');
    await page.getByText('80.0 MB').waitFor();
    const heights = await page
      .locator('#library-panel-0 .tag-chip')
      .evaluateAll((chips) => chips.map((chip) => Math.round(chip.getBoundingClientRect().height)));
    assert.deepEqual([...new Set(heights)].length, 1, 'filter buttons should be alike');
    assert.deepEqual(await shown(), ['big', 'mid', 'small', 'lost']);
    await sizes.getByRole('button', { name: 'Above 10 MB' }).click();
    await page.getByText('Showing 2 ·').waitFor();
    await page.locator('#media-type-filter').getByRole('button', { name: 'Photos' }).click();
    await waitForQuery('?type=image&minMb=10&sort=size-desc');
    assert.deepEqual(await shown(), ['mid']);
    await page.reload();
    await page.getByText('Showing 1 ·').waitFor();
    assert.deepEqual(await pills('library-active-filters'), ['Type: Photos×', 'Above 10 MB×']);
    await page.locator('#library-clear-filters').click();
    await page.getByText('Showing 4 ·').waitFor();
    assert.deepEqual(await shown(), ['big', 'mid', 'small', 'lost']);

    // The Vault asks the server for the same sizes.
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: true } }),
    );
    await page.route('**/api/media/media-list?*', (route) =>
      route.fulfill({ json: { files: [], total: 0, typeCounts: {} } }),
    );
    const request = page.waitForRequest(/media-list\?.*vault=vaulted/);
    await page.goto(`${baseUrl}/vault?minMb=50&sort=size-desc`);
    const { searchParams } = new URL((await request).url());
    assert.equal(searchParams.get('minSize'), String(50 * MB));
    assert.equal(searchParams.get('sort'), 'size-desc');
  } finally {
    await context.close();
  }
}
module.exports = { runSizeFilterScenarios };
