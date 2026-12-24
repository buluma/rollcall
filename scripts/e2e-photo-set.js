'use strict';
/* global document, HTMLMediaElement */
const assert = require('assert');

// "Make photo set" in the media viewer: start, watch progress, untick the
// duds, save. The API is mocked; tests/photoSetRoutes.test.js covers its rules.
const PREVIEW =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function runPhotoSetScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = () => Promise.resolve();
    });

    const writes = [];
    let set = null;
    let saveFails = true;
    const running = (id) => ({ id, state: 'running', done: 1, total: 4, error: null, photos: [] });
    const photos = [1.5, 4, 62].map((sec) => ({ sec, preview: PREVIEW }));
    await page.route('**/api/media/photo-sets**', (route) => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const method = request.method();
      if (method === 'GET') {
        assert.equal(searchParams.get('url'), '/media-files/clip.mp4');
        return route.fulfill({ json: { set } });
      }
      writes.push({ method, pathname, body: request.postDataJSON() });
      if (method === 'DELETE') {
        set = null;
        return route.fulfill({ json: { ok: true } });
      }
      if (pathname.endsWith('/save')) {
        if (saveFails) return route.fulfill({ status: 500, json: { error: 'disk full' } });
        set = null;
        return route.fulfill({
          status: 201,
          json: { saved: [{ url: '/media-files/a.jpg' }], vaulted: true },
        });
      }
      set = running('set-1');
      return route.fulfill({ status: 202, json: { set } });
    });
    await page.route('**/api/media/similar-shots**', (route) =>
      route.fulfill({
        json: {
          state: 'complete',
          offset: 0,
          groupCount: 1,
          groups: [
            {
              files: [
                { url: '/media-files/clip.mp4', type: 'video', distance: 0 },
                { url: '/media-files/still.jpg', type: 'image', distance: 1 },
              ],
            },
          ],
        },
      }),
    );

    await page.goto(`${baseUrl}/maintenance`);
    await page
      .locator('summary')
      .filter({ hasText: /^Similar shots$/ })
      .click();
    await page.locator('.similar-shot-group button').first().click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    const panel = viewer.getByRole('region', { name: 'Photo set' });
    const open = viewer.getByRole('button', { name: 'Make photo set' });

    // One click starts it. A video that ends must not page away from the panel.
    await open.click();
    const progress = panel.getByRole('progressbar', { name: 'Photo set progress' });
    await progress.waitFor();
    assert.equal(await progress.getAttribute('max'), '4');
    await viewer.locator('video').evaluate((video) => video.dispatchEvent(new Event('ended')));
    assert.equal(await viewer.locator('.lightbox-counter').textContent(), '1 / 2');

    // Closing the panel and coming back picks up the same set.
    await viewer.getByRole('button', { name: 'Close photo set' }).click();
    await panel.waitFor({ state: 'detached' });
    set = { ...running('set-1'), state: 'ready', photos };
    await open.click();
    await panel.getByRole('img', { name: 'Photo at 1:02' }).waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].body, { url: '/media-files/clip.mp4' });

    // Everything starts ticked; only what stays ticked is saved.
    await panel.getByRole('button', { name: 'Save 3 photos' }).waitFor();
    await panel.getByRole('button', { name: 'Untick all' }).click();
    assert.equal(await panel.getByRole('button', { name: 'Save 0 photos' }).isDisabled(), true);
    await panel.getByRole('button', { name: 'Tick all' }).click();
    await panel.getByRole('checkbox', { name: 'Keep the photo at 0:04' }).uncheck();
    await panel.getByRole('button', { name: 'Save 2 photos' }).click();

    // A failed save keeps the photos and the choice.
    await panel.getByRole('alert').getByText('disk full').waitFor();
    assert.equal(
      await panel.getByRole('checkbox', { name: 'Keep the photo at 0:04' }).isChecked(),
      false,
    );
    saveFails = false;
    await panel.getByRole('button', { name: 'Save 2 photos' }).click();
    await panel.getByText('Saved 1 photo to the Vault.').waitFor();
    assert.deepEqual(writes.at(-1), {
      method: 'POST',
      pathname: '/api/media/photo-sets/set-1/save',
      body: { photos: [0, 2] },
    });

    // Reopening makes a new one; a failure offers another try.
    await viewer.getByRole('button', { name: 'Close photo set' }).click();
    await open.click();
    await progress.waitFor();
    set = { ...running('set-1'), state: 'failed', error: 'face detection failed: timeout' };
    await panel.getByText('Could not make a photo set: face detection failed: timeout').waitFor();
    await panel.getByRole('button', { name: 'Try again' }).click();
    await progress.waitFor();

    // Phone: the grid scrolls inside the panel, not the page sideways.
    set = { ...running('set-1'), state: 'ready', photos };
    await page.setViewportSize({ width: 390, height: 844 });
    await panel.getByRole('button', { name: 'Save 3 photos' }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= 390),
      true,
      'no sideways scroll on a phone',
    );

    await panel.getByRole('button', { name: 'Discard' }).click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(writes.at(-1).method, 'DELETE');

    // Photos have no such button.
    await viewer.getByRole('button', { name: 'Next', exact: true }).click();
    await viewer.locator('img.lightbox-media').waitFor();
    assert.equal(await open.count(), 0);
  } finally {
    await context.close();
  }
}

module.exports = { runPhotoSetScenarios };
