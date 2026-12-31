'use strict';
/* global document */
const assert = require('assert');

// The person, Favorites and Review pages open the SvelteKit media viewer with
// their favorite and delete handlers, Favorites renders its cards itself, and
// no page in the app loads the legacy viewer scripts any more.
async function runMediaViewerPageScenarios(browser, signIn, baseUrl, webUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const legacyScripts = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (['/common.js', '/lightbox.js'].includes(pathname)) legacyScripts.push(page.url());
    });
    page.on('dialog', (dialog) => dialog.accept());
    // The smoke proxy still serves the legacy People page at "/".
    await page.route(
      (url) => url.pathname === '/' || url.pathname === '/__data.json',
      async (route) => {
        const url = new URL(route.request().url());
        return route.fulfill({
          response: await route.fetch({ url: `${webUrl}${url.pathname}${url.search}` }),
        });
      },
    );
    let favorites = [];
    await page.route('**/api/media/favorites', (route) => {
      if (route.request().method() !== 'POST') return route.fulfill({ json: { favorites } });
      const { url } = route.request().postDataJSON();
      favorites = favorites.includes(url)
        ? favorites.filter((item) => item !== url)
        : [...favorites, url];
      return route.fulfill({ json: { favorited: favorites.includes(url) } });
    });
    const deleted = [];
    await page.route('**/api/media/media', (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      deleted.push(route.request().postDataJSON().url);
      return route.fulfill({ json: { ok: true } });
    });
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    const files = [
      { url: '/media-files/first.jpg', type: 'image' },
      { url: '/media-files/second.jpg', type: 'image' },
    ];

    // Person page: favorite and delete through the viewer.
    await page.route(/\/api\/media\/persons\/p1(\?|$)/, (route) =>
      route.fulfill({
        json: { id: 'p1', name: 'Alice', faces: [], files, total: files.length, tags: [] },
      }),
    );
    await page.goto(`${baseUrl}/person/p1`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await viewer.waitFor();
    await page.keyboard.press('f');
    await viewer.getByRole('button', { name: 'Remove from favorites' }).waitFor();
    await page.keyboard.press('d');
    await page.waitForFunction(() => document.querySelector('.lightbox-counter')?.hidden);
    assert.deepEqual(deleted, ['/media-files/first.jpg']);
    await page.keyboard.press('Escape');

    // Review inbox opens the viewer with its handlers too.
    await page.route('**/api/media/media-list?*', (route) =>
      new URL(route.request().url()).searchParams.has('inbox')
        ? route.fulfill({ json: { files, total: files.length } })
        : route.continue(),
    );
    await page.goto(`${baseUrl}/review?queue=inbox`);
    await page.getByRole('button', { name: 'Open first.jpg' }).click();
    await viewer.waitFor();
    assert.equal(await viewer.getByRole('button', { name: 'Delete media' }).count(), 1);
    await page.keyboard.press('Escape');

    // Favorites: cards render here, open the viewer and keep their actions.
    const favoriteFiles = [
      {
        url: '/media-files/first.jpg',
        type: 'image',
        author: { handle: '@alice' },
        description: 'Morning #walk',
      },
      { url: '/media-files/clip.mp4', type: 'video' },
    ];
    favorites = favoriteFiles.map((file) => file.url);
    await page.route(/media-list\?.*favoritesOnly=true/, (route) => {
      const shown = favoriteFiles.filter((file) => favorites.includes(file.url));
      return route.fulfill({ json: { files: shown, total: shown.length } });
    });
    await page.goto(`${baseUrl}/favorites`);
    const first = page.locator('#media-grid .media-card').first();
    await first.waitFor();
    assert.equal(await first.getAttribute('data-url'), '/media-files/first.jpg');
    assert.equal(
      await first.locator('.media-thumb img').getAttribute('src'),
      '/api/media/thumb/first.jpg?card=1',
    );
    assert.equal(
      await page.locator('#media-grid .media-card').nth(1).locator('.byline').textContent(),
      'clip.mp4',
    );
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await viewer.waitFor();
    assert.equal(await viewer.locator('.lightbox-counter').textContent(), '1 / 2');
    await page.keyboard.press('Escape');
    // The card's star un-favorites, which takes it off the Favorites grid.
    await page
      .locator('#media-grid .media-card[data-url="/media-files/clip.mp4"]')
      .getByRole('button', { name: 'Remove from favorites' })
      .click();
    await page
      .locator('#media-grid .media-card[data-url="/media-files/clip.mp4"]')
      .waitFor({ state: 'detached' });
    assert.equal(favorites.includes('/media-files/clip.mp4'), false);
    // Starring it again in the viewer brings a card back.
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await viewer.waitFor();
    await page.keyboard.press('f');
    await first.waitFor({ state: 'detached' });
    await page.keyboard.press('f');
    await first.waitFor();
    await page.keyboard.press('Escape');
    // A hashtag on a card filters the favorites by it, as in the Library.
    await first.getByText('ⓘ').click();
    await first.getByRole('button', { name: '#walk' }).click();
    await page.waitForURL(
      (url) => url.pathname === '/favorites' && url.searchParams.get('tag') === '#walk',
    );

    // No page in the app loads the legacy viewer scripts.
    for (const path of [
      '/',
      '/library',
      '/vault',
      '/albums',
      '/favorites',
      '/overview',
      '/review',
      '/duplicates',
      '/following',
      '/maintenance',
      '/person/p1',
    ]) {
      await page.goto(`${baseUrl}${path}`);
      await page.waitForLoadState('networkidle');
    }
    assert.deepEqual(legacyScripts, [], 'no page should load the legacy viewer scripts');
  } finally {
    await context.close();
  }
}
module.exports = { runMediaViewerPageScenarios };
