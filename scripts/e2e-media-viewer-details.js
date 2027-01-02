'use strict';
/* global document, HTMLMediaElement */
const assert = require('assert');

// Viewer behaviors tests/lightboxViewer.test.js pins for the legacy viewer,
// checked on the SvelteKit one: action order, which controls each media type
// gets, the live-region announcement, Tab wrap points, fullscreen state, and
// a stale delete not touching a newer open's delete button.
async function runMediaViewerDetailScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = () => Promise.resolve();
      HTMLMediaElement.prototype.pause = () => {};
    });
    page.on('dialog', (dialog) => dialog.accept());
    const files = [
      { url: '/media-files/first.jpg', type: 'image' },
      { url: '/media-files/second.jpg', type: 'image' },
      { url: '/media-files/clip.mp4', type: 'video' },
    ];
    await page.route('**/api/media/media-list?*', (route) =>
      new URL(route.request().url()).searchParams.get('limit') === '1'
        ? route.continue()
        : route.fulfill({
            json: { files, total: files.length, typeCounts: { image: 2, video: 1 } },
          }),
    );
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: [] } }),
    );
    await page.route('**/api/media/media', async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return route.fulfill({ json: { ok: true } });
    });
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    const actionLabels = () =>
      viewer
        .locator('.lightbox-actions > :not([hidden])')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
    const live = () => viewer.locator('.sr-only').textContent();
    const focusedLabel = () =>
      page.evaluate(() =>
        document.activeElement?.tagName === 'VIDEO'
          ? 'video'
          : document.activeElement?.getAttribute('aria-label'),
      );

    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await viewer.waitFor();

    // One action area, in the legacy order; images get search and zoom.
    assert.deepEqual(await actionLabels(), [
      'Add to favorites',
      'Show details',
      'Download',
      'Open original or source',
      'Reveal in Library',
      'More like this',
      'Find similar images',
      'Delete media',
      'Zoom out',
      'Actual size',
      'Zoom in',
      'Fullscreen',
      'Hide page',
      'Close',
    ]);
    assert.equal(await live(), 'Image 1 of 3: first.jpg');

    // Tab wraps from Close back to the first control.
    await page.keyboard.press('ArrowRight');
    assert.equal(await live(), 'Image 2 of 3: second.jpg');
    await viewer.getByRole('button', { name: 'Close' }).focus();
    await page.keyboard.press('Tab');
    assert.equal(await focusedLabel(), 'Previous');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await focusedLabel(), 'Close');

    // Videos get playback speed instead of search and zoom, and the video
    // itself sits in the Tab order between Previous and Next.
    await page.keyboard.press('ArrowRight');
    assert.equal(await live(), 'Video 3 of 3: clip.mp4');
    assert.deepEqual(await actionLabels(), [
      'Add to favorites',
      'Show details',
      'Download',
      'Open original or source',
      'Reveal in Library',
      'More like this',
      'Save a moment',
      'Make photo set',
      'Delete media',
      'Playback speed 1 times',
      'Fullscreen',
      'Hide page',
      'Close',
    ]);
    await viewer.getByRole('button', { name: 'Previous' }).focus();
    await page.keyboard.press('Tab');
    assert.equal(await focusedLabel(), 'video');

    // The fullscreen button follows the browser's fullscreen state, and
    // closing leaves fullscreen.
    await viewer.getByRole('button', { name: 'Fullscreen' }).click();
    await viewer.getByRole('button', { name: 'Exit fullscreen' }).waitFor();
    assert.equal(
      await viewer.getByRole('button', { name: 'Exit fullscreen' }).getAttribute('aria-pressed'),
      'true',
    );
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !document.fullscreenElement);

    // A delete still pending from an earlier open doesn't disable or
    // re-enable the newer open's delete button.
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await page.keyboard.press('d');
    await page.waitForFunction(() => document.querySelector('.lightbox-delete')?.disabled === true);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Open image second.jpg' }).click();
    const remove = viewer.getByRole('button', { name: 'Delete media' });
    assert.equal(await remove.isDisabled(), false);
    await page.waitForTimeout(1500);
    assert.equal(await remove.isDisabled(), false);
    assert.equal(await viewer.locator('.lightbox-counter').textContent(), '2 / 3');
    await page.keyboard.press('Escape');
  } finally {
    await context.close();
  }
}
module.exports = { runMediaViewerDetailScenarios };
