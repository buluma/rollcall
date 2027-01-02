'use strict';
/* global window, document, HTMLMediaElement, HTMLVideoElement, CanvasRenderingContext2D */
const assert = require('assert');

// Moment Albums UI (RC-76, part 2): saving a moment from the viewer, the
// Albums page's list and an album's own page (reorder, missing source, play
// at the moment's start). The API is mocked; its rules are covered by
// tests/momentAlbumRoutes.test.js.
async function runMomentAlbumScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.__seeks = [];
      window.__previews = [];
      Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { get: () => 320 });
      Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { get: () => 180 });
      CanvasRenderingContext2D.prototype.drawImage = () => {};
      const proto = HTMLMediaElement.prototype;
      let now = 12;
      proto.play = () => Promise.resolve();
      proto.pause = () => {};
      Object.defineProperty(proto, 'readyState', { configurable: true, get: () => 1 });
      Object.defineProperty(proto, 'duration', { configurable: true, get: () => 60 });
      Object.defineProperty(proto, 'currentTime', {
        configurable: true,
        get: () => now,
        set(value) {
          if (!this.isConnected) {
            window.__previews.push(value);
            if (!window.__holdPreview) this.dispatchEvent(new Event('seeked'));
            return;
          }
          now = value;
          window.__seeks.push(value);
        },
      });
    });

    const writes = [];
    let albums = [];
    let failNextSave = false;
    let failNextLoad = false;
    const detail = {
      id: 'album-1',
      name: 'Punchlines',
      entryCount: 2,
      cover: { mediaUrl: '/media-files/clip.mp4', start: 12 },
      entries: [
        {
          id: 'e1',
          mediaUrl: '/media-files/clip.mp4',
          start: 12,
          end: 17,
          title: 'Setup',
          type: 'video',
          missing: false,
        },
        {
          id: 'e2',
          mediaUrl: '/media-files/gone.mp4',
          start: 3,
          end: 6,
          title: null,
          type: 'video',
          missing: true,
        },
        {
          id: 'e3',
          mediaUrl: '/media-files/other.mp4',
          start: 30,
          end: 33,
          title: 'Payoff',
          type: 'video',
          missing: false,
        },
      ],
    };
    await page.route('**/api/media/moment-albums**', async (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      const method = request.method();
      if (method !== 'GET') writes.push({ method, pathname, body: request.postDataJSON() });
      if (method === 'GET' && pathname === '/api/media/moment-albums') {
        return route.fulfill({ json: { albums } });
      }
      if (method === 'POST' && pathname === '/api/media/moment-albums') {
        const album = {
          id: 'album-1',
          name: request.postDataJSON().name,
          entryCount: 0,
          cover: null,
          entries: [],
        };
        albums = [album];
        return route.fulfill({ status: 201, json: { album } });
      }
      if (method === 'POST' && pathname.endsWith('/entries')) {
        return route.fulfill({
          status: 201,
          json: { entry: { id: 'e1', ...request.postDataJSON() } },
        });
      }
      if (method === 'PATCH' && pathname.includes('/entries/')) {
        if (failNextSave) {
          failNextSave = false;
          return route.fulfill({
            status: 400,
            json: { error: 'The end must be after the start.' },
          });
        }
        const entry = detail.entries.find((item) => item.id === pathname.split('/').at(-1));
        Object.assign(entry, request.postDataJSON());
        return route.fulfill({ json: { entry } });
      }
      if (method === 'DELETE' && pathname.endsWith('/entries/e2')) {
        detail.entries = detail.entries.filter((item) => item.id !== 'e2');
        return route.fulfill({ json: { ok: true } });
      }
      if (method === 'PUT' && pathname.endsWith('/order')) {
        const ids = request.postDataJSON().entryIds;
        if (ids.length !== detail.entries.length)
          return route.fulfill({
            status: 400,
            json: { error: 'order must list every entry once' },
          });
        detail.entries = ids.map((id) => detail.entries.find((entry) => entry.id === id));
        return route.fulfill({ json: { album: detail } });
      }
      if (failNextLoad) {
        failNextLoad = false;
        return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
      }
      return route.fulfill({ json: { album: detail } });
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
                { url: '/media-files/other.mp4', type: 'video', distance: 1 },
              ],
            },
          ],
        },
      }),
    );

    await page.route('**/api/media/media-faces?**', (route) =>
      route.fulfill({
        json: {
          persons: [
            { id: 'a', name: 'Alice' },
            { id: 'b', name: 'Bob' },
          ],
          detections: route.request().url().includes('clip.mp4')
            ? [
                { personId: 'a', frameSec: 4 },
                { personId: 'b', frameSec: 7 },
                { personId: 'a', frameSec: 12 },
              ]
            : [],
        },
      }),
    );

    // Save a moment from the viewer into a new album.
    await page.goto(`${baseUrl}/maintenance`);
    await page
      .locator('summary')
      .filter({ hasText: /^Similar shots$/ })
      .click();
    await page.locator('.similar-shot-group button').first().click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    await viewer.waitFor();
    const seek = viewer.getByRole('slider', { name: 'Seek video' });
    await seek.hover();
    const preview = viewer.locator('.timeline-preview img');
    await preview.waitFor({ timeout: 3000 });
    assert.equal(await page.evaluate(() => window.__seeks.length), 0);
    await seek.press('ArrowRight');
    await viewer.getByText('0:12.1', { exact: true }).first().waitFor();
    assert.equal(await page.evaluate(() => window.__seeks.at(-1)), 12.1);
    await preview.waitFor();
    await seek.press('ArrowLeft');
    await preview.waitFor();
    const count = await page.evaluate(() => window.__previews.length);
    await seek.press('ArrowRight');
    await preview.waitFor();
    assert.equal(await page.evaluate(() => window.__previews.length), count);
    await viewer.getByRole('button', { name: 'Alice at 0:04' }).click();
    await viewer.getByRole('button', { name: 'Next detection' }).click();
    assert.equal(await page.evaluate(() => window.__seeks.at(-1)), 12);
    assert.equal(
      await viewer.getByRole('button', { name: 'Bob at 0:07' }).getAttribute('aria-pressed'),
      'false',
    );
    await viewer.getByRole('button', { name: 'Capture at 0:12' }).click();
    const panel = viewer.getByRole('form', { name: 'Save a moment' });
    await panel.waitFor();
    // The panel's fields share the People search/filter control look.
    for (const field of [panel.getByLabel('Start (s)'), panel.locator('select')]) {
      const look = await field.evaluate((element) => {
        const style = window.getComputedStyle(element);
        return {
          background: style.backgroundColor,
          border: `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}`,
          radius: style.borderTopLeftRadius,
          height: element.getBoundingClientRect().height,
        };
      });
      assert.deepEqual(
        { ...look, height: look.height >= 38 },
        {
          background: 'rgb(28, 28, 31)',
          border: '1px solid rgb(48, 48, 52)',
          radius: '8px',
          height: true,
        },
      );
    }
    assert.equal(await panel.getByLabel('Start (s)').inputValue(), '12');
    assert.equal(await panel.getByLabel('End (s)').inputValue(), '17');
    await panel.getByText('0:12 – 0:17').waitFor();
    // Typing "n" and "p" in a field must not page through the viewer.
    await panel.getByLabel('Title (optional)').fill('');
    await panel.getByLabel('Title (optional)').pressSequentially('np punchline');
    assert.equal(await viewer.locator('.lightbox-counter').textContent(), '1 / 2');
    await panel.getByLabel('New album name').fill('Punchlines');
    await panel.getByRole('button', { name: 'Save moment' }).click();
    await panel.getByText('Saved 0:12 – 0:17 to “Punchlines”.').waitFor();
    assert.deepEqual(writes.slice(0, 2), [
      { method: 'POST', pathname: '/api/media/moment-albums', body: { name: 'Punchlines' } },
      {
        method: 'POST',
        pathname: '/api/media/moment-albums/album-1/entries',
        body: { mediaUrl: '/media-files/clip.mp4', start: 12, end: 17, title: 'np punchline' },
      },
    ]);
    await viewer.getByRole('button', { name: 'Next', exact: true }).click();
    await seek.waitFor();
    assert.equal(await viewer.locator('.timeline-samples').count(), 0);
    await seek.hover();
    await preview.waitFor();
    await page.evaluate(() => {
      window.__holdPreview = true;
      window.__previews = [];
      window.dispatchEvent(new Event('rollcall-media-changed'));
    });
    await preview.waitFor({ state: 'detached' });
    await page.mouse.move(0, 0);
    await seek.hover();
    await page.waitForFunction(() => window.__previews.length > 0);
    assert.equal(await preview.count(), 0);
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await viewer.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.timeline-preview').count(), 0);

    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: false } }),
    );
    // The Albums page lists it and links to the album.
    albums = [
      {
        id: 'album-1',
        name: 'Punchlines',
        entryCount: 2,
        cover: { mediaUrl: '/media-files/clip.mp4', start: 12 },
      },
    ];
    await page.goto(`${baseUrl}/albums`);
    const card = page.locator('#moment-albums-grid').getByRole('link', { name: /Punchlines/ });
    await card.getByText('2 moments · starts at 0:12').waitFor();
    const button = await page.locator('#moment-album-new').boundingBox();
    const grid = await page.locator('#moment-albums-grid').boundingBox();
    assert.ok(grid.y - button.y - button.height >= 12);
    const smart = page.getByRole('region', { name: 'Smart albums' });
    const moments = page.getByRole('region', { name: 'Moment albums' });
    const hashtags = page.getByRole('region', { name: 'Hashtag albums' });
    assert.equal(await smart.getByRole('button', { name: 'New smart album' }).count(), 1);
    await smart.getByRole('button', { name: 'New smart album' }).press('Enter');
    await smart.getByLabel('Name', { exact: true }).waitFor();
    assert.equal(await smart.getByLabel('Location').inputValue(), '');
    await smart.getByRole('button', { name: 'Cancel' }).click();
    await moments.getByText(/Save a moment/).waitFor();
    await moments.getByRole('button', { name: 'New moment album' }).press('Enter');
    await moments.getByLabel('Name', { exact: true }).waitFor();
    await moments.getByRole('button', { name: 'Cancel' }).click();
    await hashtags.getByText(/automatically/i).waitFor();
    // Covers and moment thumbnails show the frame at the moment's start.
    assert.match(
      await card.locator('img').getAttribute('src'),
      /\/api\/media\/thumb\/clip\.mp4\?full=1&frame=12$/,
    );
    await card.click();
    await page.waitForURL(/\/albums\/moments\/album-1$/);
    await page.getByRole('heading', { name: 'Punchlines' }).waitFor();
    await page.getByText('Source no longer in the library').waitFor();

    // Reorder sends the full new order.
    assert.equal(await page.getByLabel('Start (s)').count(), 0);
    await page.getByText('Setup', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Play album' }).click();
    await viewer.waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Edit album' }).press('Enter');
    const setup = page.locator('.moment-entry').first();
    const payoff = page.locator('.moment-entry').last();
    const payoffTitle = payoff.getByLabel('Title', { exact: true });
    await setup.getByLabel('End (s)').fill('18');
    await payoffTitle.fill('Revised payoff');
    await payoff.getByLabel('End (s)').fill('34');
    // Returning while already locked must leave the unsaved draft alone.
    for (const responseStatus of [200, 503]) {
      if (responseStatus === 503)
        await page.route(
          '**/api/vault/status',
          (route) => route.fulfill({ status: 503, json: { error: 'offline' } }),
          { times: 1 },
        );
      const status = page.waitForResponse('**/api/vault/status');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      const response = await status;
      assert.equal(response.status(), responseStatus);
      await response.finished();
      await page.evaluate(() => new Promise((resolve) => window.requestAnimationFrame(resolve)));
      assert.equal(await setup.getByLabel('End (s)').inputValue(), '18');
    }
    page.once('dialog', (dialog) => dialog.dismiss());
    await page.getByRole('button', { name: 'Done editing' }).click();
    assert.equal(await setup.getByLabel('End (s)').inputValue(), '18');
    await setup.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('button', { name: 'Play moment 1, 0:12 to 0:18' }).waitFor();
    assert.equal(await payoffTitle.inputValue(), 'Revised payoff');
    assert.equal(await payoff.getByLabel('End (s)').inputValue(), '34');
    await page.getByRole('button', { name: 'Move moment 1 down' }).press('Enter');
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.moment-entry')][0]?.classList.contains('is-missing'),
    );
    assert.deepEqual(writes.at(-1), {
      method: 'PUT',
      pathname: '/api/media/moment-albums/album-1/order',
      body: { entryIds: ['e2', 'e1', 'e3'] },
    });
    assert.equal(await payoffTitle.inputValue(), 'Revised payoff');

    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('.moment-entry').first().getByRole('button', { name: 'Remove' }).click();
    await page.getByText('Source no longer in the library').waitFor({ state: 'detached' });
    assert.equal(await payoffTitle.inputValue(), 'Revised payoff');
    const savePayoff = payoff.getByRole('button', { name: 'Save' });
    failNextSave = true;
    await savePayoff.click();
    await page.getByText('The end must be after the start.').waitFor();
    await savePayoff.and(page.locator(':enabled')).waitFor();
    assert.equal(await payoffTitle.inputValue(), 'Revised payoff');
    assert.equal(await payoff.getByLabel('End (s)').inputValue(), '34');

    // A refresh that fails for the moment keeps the album and its drafts.
    const refresh = () =>
      page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    failNextLoad = true;
    await refresh();
    const refreshError = page.getByText('Could not refresh the album: Temporarily unavailable');
    await refreshError.waitFor();
    assert.equal(await payoffTitle.inputValue(), 'Revised payoff');
    await refresh();
    await refreshError.waitFor({ state: 'detached' });
    assert.equal(await payoffTitle.inputValue(), 'Revised payoff');

    // A moment added elsewhere makes the shown order out of date: a refused
    // reorder brings it in, so the next one can succeed.
    detail.entries.unshift({ ...detail.entries[0], id: 'e4', title: 'Added elsewhere' });
    await page.getByRole('button', { name: 'Move moment 1 down' }).click();
    await page.getByText('order must list every entry once').waitFor();
    await page.waitForFunction(() => document.querySelectorAll('.moment-entry').length === 3);
    assert.equal(await payoffTitle.inputValue(), 'Revised payoff');
    detail.entries.shift();
    await refresh();
    await page.waitForFunction(() => document.querySelectorAll('.moment-entry').length === 2);
    assert.equal(await payoffTitle.inputValue(), 'Revised payoff');

    await savePayoff.click();
    await page.getByRole('button', { name: 'Play moment 2, 0:30 to 0:34' }).waitFor();
    await page.getByRole('button', { name: 'Done editing' }).press('Enter');
    await page.getByText('Revised payoff', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Remove', exact: true }).count(), 0);

    await page.reload();
    await page.getByText('Revised payoff', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Play moment 1, 0:12 to 0:18' }).waitFor();
    await page.getByRole('button', { name: 'Play moment 2, 0:30 to 0:34' }).waitFor();

    // One moment on its own opens at its start and stops at its end.
    const reachEnd = (seconds) =>
      viewer.locator('video').evaluate((video, at) => {
        video.currentTime = at;
        video.dispatchEvent(new Event('timeupdate'));
      }, seconds);
    await page.evaluate(() => {
      window.__seeks = [];
    });
    await page.getByRole('button', { name: /^Play moment 1, 0:12 to 0:18$/ }).click();
    await viewer.waitFor();
    await page.waitForFunction(() => window.__seeks.includes(12));
    await reachEnd(18.1);
    assert.equal(await viewer.locator('.lightbox-counter').textContent(), '1 / 2');
    await page.keyboard.press('Escape');

    // "Play album" goes on to the next playable moment, at its start.
    await page.evaluate(() => {
      window.__seeks = [];
    });
    await page.getByRole('button', { name: 'Play album' }).click();
    await viewer.waitFor();
    await page.waitForFunction(() => window.__seeks.includes(12));
    await reachEnd(18.1);
    await viewer.locator('.lightbox-counter').getByText('2 / 2').waitFor();
    await page.waitForFunction(() => window.__seeks.includes(30));
  } finally {
    await context.close();
  }
}
module.exports = { runMomentAlbumScenarios };
