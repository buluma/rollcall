'use strict';
/* global document, HTMLMediaElement */
const assert = require('assert');

// The media viewer's per-page actions (favorite, delete, reverse search),
// image zoom, video speed and the info panel, through the Library, which
// passes all of its handlers.
async function runMediaViewerActionScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = () => Promise.resolve();
      HTMLMediaElement.prototype.pause = () => {};
    });
    const legacyScripts = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (['/common.js', '/lightbox.js'].includes(pathname)) legacyScripts.push(pathname);
    });
    page.on('dialog', (dialog) => dialog.accept());
    let favorites = [];
    await page.route('**/api/media/favorites', (route) => {
      if (route.request().method() !== 'POST') return route.fulfill({ json: { favorites } });
      const { url } = route.request().postDataJSON();
      favorites = favorites.includes(url)
        ? favorites.filter((item) => item !== url)
        : [...favorites, url];
      return route.fulfill({ json: { favorited: favorites.includes(url) } });
    });
    const files = [
      {
        url: '/media-files/first.jpg',
        type: 'image',
        sourceUrl: 'https://www.tiktok.com/@alice/video/1',
        description: 'Morning #walk',
        provenance: { method: 'download', arrivedAt: 1735689600, sourceAccount: '@alice' },
      },
      { url: '/media-files/second.jpg', type: 'image' },
      { url: '/media-files/third.jpg', type: 'image' },
    ];
    await page.route('**/api/media/media-list?*', (route) =>
      new URL(route.request().url()).searchParams.get('limit') === '1'
        ? route.continue()
        : route.fulfill({ json: { files, total: files.length, typeCounts: { image: 3 } } }),
    );
    let faceLookups = 0;
    await page.route('**/api/media/media-faces?*', (route) => {
      faceLookups += 1;
      return route.fulfill({ json: { persons: [{ id: 'p-alice', name: 'Alice' }] } });
    });
    const deleted = [];
    await page.route('**/api/media/media', (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      deleted.push(route.request().postDataJSON().url);
      return route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    await viewer.waitFor();

    // Favorite: the star reflects the page's own state after the toggle.
    const star = viewer.getByRole('button', { name: 'Add to favorites' });
    await star.click();
    await viewer.getByRole('button', { name: 'Remove from favorites' }).waitFor();
    await page.keyboard.press('f');
    await viewer.getByRole('button', { name: 'Add to favorites' }).waitFor();

    // Info panel: metadata, source, import details; faces load only when open.
    assert.equal(faceLookups, 0);
    await page.keyboard.press('i');
    const panel = viewer.locator('.lightbox-meta');
    await panel.getByText('Morning').waitFor();
    assert.equal(await panel.locator('.tag-chip', { hasText: '#walk' }).count(), 1);
    assert.equal(
      await panel.getByRole('link', { name: 'View on TikTok ↗' }).getAttribute('href'),
      'https://www.tiktok.com/@alice/video/1',
    );
    await panel.getByText('Method: Download').waitFor();
    await panel.getByText('Source account: @alice').waitFor();
    await panel.getByText('People in this file').waitFor();
    assert.equal(faceLookups, 1);
    assert.equal(
      await viewer.getByRole('button', { name: 'Hide details' }).getAttribute('aria-pressed'),
      'true',
    );

    // Zoom: in, back out, then actual size.
    await viewer.getByRole('button', { name: 'Zoom in' }).click();
    assert.equal(await viewer.locator('.lightbox-stage.is-zoomed').count(), 1);
    await viewer.getByRole('button', { name: 'Zoom out' }).click();
    assert.equal(await viewer.locator('.lightbox-stage.is-zoomed').count(), 0);
    await viewer.getByRole('button', { name: 'Actual size' }).click();
    assert.equal(await viewer.locator('.lightbox-stage.is-actual-size').count(), 1);
    await viewer.getByRole('button', { name: 'Fit to screen' }).waitFor();

    // Delete: the next file takes its place.
    await page.keyboard.press('ArrowRight');
    assert.equal(await viewer.locator('.lightbox-counter').textContent(), '2 / 3');
    await page.keyboard.press('d');
    await page.waitForFunction(
      () => document.querySelector('.lightbox-counter')?.textContent === '2 / 2',
    );
    assert.deepEqual(deleted, ['/media-files/second.jpg']);
    assert.equal(
      await viewer.locator('img.lightbox-media').getAttribute('src'),
      '/media-files/third.jpg',
    );

    // A delete still pending when the viewer is closed and reopened on
    // another file must not edit the new list.
    await page.keyboard.press('Escape');
    await page.unroute('**/api/media/media');
    await page.route('**/api/media/media', async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return route.fulfill({ json: { ok: true } });
    });
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await page.keyboard.press('d');
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Open image third.jpg' }).click();
    await page.waitForTimeout(1500);
    assert.equal(await viewer.locator('.lightbox-counter').textContent(), '3 / 3');
    assert.equal(
      await viewer.locator('img.lightbox-media').getAttribute('src'),
      '/media-files/third.jpg',
    );
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('i');

    // The person page still uses the legacy viewer until it switches over,
    // so check the Library's requests before leaving it.
    assert.deepEqual(legacyScripts, [], 'the Library should not load the legacy viewer');

    // A face chip opens that person and closes the viewer.
    await page.keyboard.press('ArrowLeft');
    await panel.getByRole('link', { name: 'Alice' }).click();
    await page.waitForURL((url) => url.pathname === '/person/p-alice');
    await viewer.waitFor({ state: 'hidden' });

    // Reverse search hands the image to Duplicates.
    await page.route('**/api/media/reverse-search', (route) =>
      route.fulfill({ json: { matches: [], indexedCount: 0 } }),
    );
    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await viewer.getByRole('button', { name: 'Find similar images' }).click();
    await page.waitForURL((url) => url.pathname === '/duplicates');
    await viewer.waitFor({ state: 'hidden' });

    // Playback speed cycles on a video (Maintenance's similar shots).
    await page.route('**/api/media/similar-shots**', (route) =>
      route.fulfill({
        json: {
          state: 'complete',
          offset: 0,
          groupCount: 1,
          groups: [{ files: [{ url: '/media-files/clip.mp4', type: 'video', distance: 0 }] }],
        },
      }),
    );
    await page.goto(`${baseUrl}/maintenance`);
    await page
      .locator('summary')
      .filter({ hasText: /^Similar shots$/ })
      .click();
    await page.locator('.similar-shot-group button').first().click();
    const speed = viewer.getByRole('button', { name: 'Playback speed 1 times' });
    await speed.click();
    await viewer.getByRole('button', { name: 'Playback speed 1.5 times' }).waitFor();
    assert.equal(
      await page.evaluate(() => document.querySelector('video.lightbox-media')?.playbackRate),
      1.5,
    );
    assert.equal(await viewer.getByRole('button', { name: 'Zoom in' }).count(), 0);
    await page.keyboard.press('Escape');
  } finally {
    await context.close();
  }
}
module.exports = { runMediaViewerActionScenarios };
