'use strict';
/* global document, window */
const assert = require('assert');

// The Library media viewer's "Find similar images" and "Reveal in Library"
// actions must lead somewhere in the SvelteKit client.
async function runLibraryViewerScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const lightboxHidden = () =>
      page.waitForFunction(() => document.querySelector('.lightbox')?.hidden !== false);

    // Reverse search hands the image to Duplicates and runs the search there.
    let searched = false;
    await page.route('**/api/media/reverse-search', (route) => {
      searched = route.request().method() === 'POST';
      return route.fulfill({ json: { matches: [], indexedCount: 0 } });
    });
    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await page.getByRole('button', { name: 'Find similar images' }).click();
    await page.waitForURL((url) => url.pathname === '/duplicates');
    await page.getByText('No images are indexed yet.', { exact: false }).waitFor();
    assert.equal(searched, true);
    await lightboxHidden();

    // Reveal from within the Library: same route, so the page must react to
    // the URL change rather than only reading it on mount.
    await page.goto(`${baseUrl}/library`);
    const search = page.getByRole('searchbox', { name: 'Search media' });
    await search.fill('nothing-matches-this');
    await page.getByText('No matching media.', { exact: false }).waitFor();
    await search.fill('');
    await page.getByRole('button', { name: 'Open image second.jpg' }).click();
    await page.getByRole('link', { name: 'Reveal in Library' }).click();
    // The page is already at /library, so wait on the search box rather than the URL.
    await page.waitForFunction(
      () => document.getElementById('photo-search')?.value === 'second.jpg',
    );
    await page.waitForURL((url) => url.pathname === '/library' && !url.searchParams.has('reveal'));
    await page.getByRole('button', { name: 'Open image second.jpg' }).waitFor();
    // The second image was in view before the search too, so wait for the first to go.
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor({ state: 'detached' });
    await lightboxHidden();

    // A legacy reveal link arriving from another page applies on mount.
    await page.goto(`${baseUrl}/favorites`);
    await page.goto(
      `${baseUrl}/library?reveal=${encodeURIComponent('/media-files/first.jpg')}&tag=unrelated`,
    );
    await page.waitForURL(
      (url) =>
        url.pathname === '/library' &&
        !url.searchParams.has('reveal') &&
        !url.searchParams.has('tag'),
    );
    assert.equal(await search.inputValue(), 'first.jpg');
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
    await page.goto(baseUrl + '/library?sort=date-desc');
    const grid = page.locator('#media-grid');
    await grid.locator('.media-thumb img').first().waitFor();
    await page.getByRole('button', { name: 'Compact grid' }).click();
    assert.equal(await grid.getAttribute('data-density'), 'compact');
    await page.getByRole('button', { name: 'Square thumbnails' }).click();
    await page.reload();
    const thumb = grid.locator('.media-thumb img').first();
    await thumb.waitFor();
    const bounds = await thumb.boundingBox();
    assert.equal(bounds.width, bounds.height);
    const day = grid.locator('.media-date-header button').first();
    await day.click();
    assert.equal(await day.getAttribute('aria-expanded'), 'false');
    await day.click();
    await page.getByRole('button', { name: 'Videos', exact: true }).click();
    await page.getByText('No matching media.', { exact: false }).waitFor();
    await page.locator('#media-type-filter').getByText('All', { exact: true }).click();
    await thumb.waitFor();
    // Jump beyond the first two pages without requesting the intervening page.
    const offsets = [];
    await page.route('**/api/media/media-list?*', async (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (!params.has('gallery')) return route.continue();
      const offset = Number(params.get('offset'));
      offsets.push(offset);
      const months = [
        { createdAt: 1742040000, offset: 0 },
        { createdAt: 1736942400, offset: 120 },
      ];
      const dayKey = ({ createdAt }) => {
        const date = new Date(createdAt * 1000);
        return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
      };
      const dayCounts = { [dayKey(months[0])]: 120, [dayKey(months[1])]: 1 };
      const files =
        offset === 120
          ? [{ url: '/media-files/second.jpg', type: 'image', createdAt: months[1].createdAt }]
          : Array.from({ length: 60 }, (_, i) => ({
              url: '/media-files/first.jpg?i=' + i,
              type: 'image',
              createdAt: months[0].createdAt,
            }));
      await route.fulfill({
        json: {
          files,
          total: 121,
          offset,
          ...(params.has('timeZone') ? { months, dayCounts } : {}),
        },
      });
    });
    await page.reload();
    // Only 60 of the day's 120 files are loaded.
    await day.getByText('120 items', { exact: true }).waitFor();
    const rail = page.getByRole('navigation', { name: 'Library months' });
    await rail.getByRole('button', { name: 'January 2025' }).click();
    await page.getByRole('button', { name: 'Open image second.jpg' }).waitFor();
    assert.deepEqual(offsets, [0, 120]);
    await day.getByText('1 item', { exact: true }).waitFor();
    await rail.getByRole('button', { name: 'March 2025' }).click();
    await page
      .getByRole('button', { name: 'Open image second.jpg' })
      .waitFor({ state: 'detached' });
    assert.deepEqual(offsets, [0, 120, 0]);
    await page.unroute('**/api/media/media-list?*');
    await runSharedLook(page, baseUrl);
  } finally {
    await context.close();
  }
}

// Vault and Favorites (RC-200) show the same gallery and layout choices as the
// Library, and a locked Vault leaves nothing of itself behind.
async function runSharedLook(page, baseUrl) {
  const secret = { id: 'secret', name: 'Secret Person', faceUrl: null };
  let unlocked = true;
  const files = Array.from({ length: 130 }, (_, i) => ({
    url: `/media-files/first.jpg?i=${i}`,
    type: 'image',
    createdAt: 1742040000,
    people: [secret],
  }));
  const queries = [];
  await page.route('**/api/vault/status', (route) =>
    route.fulfill({ json: { configured: true, unlocked } }),
  );
  await page.route('**/api/vault/lock', (route) => {
    unlocked = false;
    return route.fulfill({ json: { unlocked } });
  });
  await page.route('**/api/media/vault/persons', (route) =>
    route.fulfill({ json: { persons: [secret] } }),
  );
  await page.route('**/api/media/favorites', (route) => {
    if (route.request().method() !== 'POST') {
      return route.fulfill({ json: { favorites: files.map(({ url }) => url) } });
    }
    const { url } = route.request().postDataJSON();
    files.splice(
      files.findIndex((file) => file.url === url),
      1,
    );
    return route.fulfill({ json: { favorited: false } });
  });
  await page.route('**/api/media/media-list?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has('gallery')) return route.continue();
    queries.push(params);
    const offset = Number(params.get('offset'));
    const shown = files.slice(offset, offset + Number(params.get('limit')));
    const date = new Date(files[0].createdAt * 1000);
    const day = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    return route.fulfill({
      json: {
        files: shown,
        total: files.length,
        typeCounts: { image: files.length, video: 0 },
        sources: ['TikTok', 'Uploaded'],
        ...(params.has('timeZone') && {
          months: [{ createdAt: files[0].createdAt, offset: 0 }],
          dayCounts: { [day]: files.length },
        }),
      },
    });
  });

  for (const [path, name] of [
    ['/vault', 'Vault'],
    ['/favorites', 'Favorites'],
  ]) {
    queries.length = 0;
    await page.goto(baseUrl + path);
    const grid = page.getByRole('region', { name: `${name} media`, exact: true });
    await grid.locator('.media-card').first().waitFor();
    assert.equal(queries[0].get('vault'), name === 'Vault' ? 'vaulted' : null);
    assert.equal(queries[0].get('favoritesOnly'), name === 'Vault' ? null : 'true');
    // The layout picked in the Library carries over.
    assert.equal(await grid.getAttribute('data-density'), 'compact');
    assert.equal(
      await page.getByRole('button', { name: 'Square thumbnails' }).getAttribute('aria-pressed'),
      'true',
    );
    await grid.locator('.media-date-header').getByText('130 items', { exact: true }).waitFor();
    const face = grid.getByRole('button', { name: 'Filter by Secret Person' }).first();
    assert.equal(await face.count(), 1);
    const card = await grid
      .locator('.media-card')
      .first()
      .evaluate((element) => {
        const style = window.getComputedStyle(element);
        return [style.borderTopWidth, style.paddingTop];
      });
    assert.deepEqual(card, ['0px', '0px'], `${name} cards should be borderless`);
  }

  // Favorites keeps its own sort and source filter.
  await page.locator('#media-sort').selectOption('person');
  await page.waitForURL((url) => url.searchParams.get('sort') === 'person');
  await page.locator('#media-sort').selectOption('date-desc');
  const filters = page.locator('summary', { hasText: /^Filters/ });
  if (await page.locator('#library-panel-0').isHidden()) await filters.click();
  await page.getByLabel('Filter by source').selectOption('TikTok');
  await page.getByRole('button', { name: 'Remove filter: Source: TikTok' }).click();
  assert.equal(
    queries.some((params) => params.get('source') === 'TikTok'),
    true,
  );
  await page.waitForURL((url) => !url.search);

  // Taking a star away far down the page neither scrolls back nor loses files.
  for (const offset of [60, 120]) {
    const next = page.waitForResponse((response) => response.url().includes(`offset=${offset}&`));
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('.media-card[data-url$="?i=0"]').waitFor();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await next;
    await page.locator('#media-grid[aria-busy=false]').waitFor();
  }
  await page.locator('#media-load-more').waitFor({ state: 'detached' });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.locator('.media-card[data-url$="?i=129"]').waitFor();
  const scrolled = await page.evaluate(() => window.scrollY);
  const last = page.locator('#media-grid .media-card').last();
  const url = await last.getAttribute('data-url');
  await last.getByRole('button', { name: 'Remove from favorites' }).click();
  await page.getByText('Showing 129 ·').waitFor();
  assert.equal(await page.locator(`.media-card[data-url="${url}"]`).count(), 0);
  assert.ok((await page.evaluate(() => window.scrollY)) > scrolled - 400, 'the page stays put');

  // Locking takes the files, the people's names and their filter with it.
  await page.goto(`${baseUrl}/vault`);
  await page.locator('#media-grid .media-card').first().waitFor();
  if (await page.locator('#library-panel-0').isHidden()) await filters.click();
  const people = page.getByRole('combobox', { name: 'Filter by person' });
  await people.fill('secret');
  await page.getByRole('option', { name: 'Secret Person' }).click();
  await page.getByRole('button', { name: 'Remove filter: Secret Person' }).waitFor();
  await page.getByRole('button', { name: 'Lock Vault' }).click();
  await page.getByRole('heading', { name: 'Vault locked' }).waitFor();
  assert.equal(await page.locator('.media-card').count(), 0);
  assert.equal((await page.content()).includes('Secret Person'), false);
}
module.exports = { runLibraryViewerScenarios };
