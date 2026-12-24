'use strict';
/* global document, window, HTMLMediaElement */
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
    // What the sidebar was last told, when that is no longer true.
    let staleRow = null;
    // Sets of other videos, by url.
    const others = new Map();
    let saveFails = true;
    const running = (id) => ({ id, state: 'running', done: 1, total: 4, error: null, photos: [] });
    const photos = [1.5, 4, 62].map((sec) => ({ sec, preview: PREVIEW }));
    await page.route('**/api/media/photo-sets**', (route) => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const method = request.method();
      if (method === 'GET' && pathname.endsWith('/current')) {
        const shown = staleRow || set;
        const held = new Map(shown && [['/media-files/clip.mp4', shown]]);
        return route.fulfill({
          json: {
            sets: [...held, ...others].map(([url, { photos: found, ...rest }]) => ({
              ...rest,
              url,
              photoCount: found.length,
            })),
          },
        });
      }
      if (method === 'GET' && others.has(searchParams.get('url')))
        return route.fulfill({ json: { set: others.get(searchParams.get('url')) } });
      if (method === 'GET') {
        assert.equal(searchParams.get('url'), '/media-files/clip.mp4');
        return route.fulfill({ json: { set } });
      }
      writes.push({ method, pathname, body: request.postDataJSON() });
      if (method === 'DELETE') {
        const other = [...others].find(([, { id }]) => pathname.endsWith(`/${id}`));
        if (other) others.delete(other[0]);
        else set = null;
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

    await runIndicatorScenario(page, baseUrl, {
      setTo: (next) => (set = next && { ...running('set-2'), ...next }),
      setStaleRow: (next) => (staleRow = next && { ...running('set-2'), ...next }),
      others,
      photos,
      writes,
    });
  } finally {
    await context.close();
  }
}

// Away from the viewer, the sidebar names the video a set belongs to and its
// card in the grid is marked.
async function runIndicatorScenario(page, baseUrl, { setTo, setStaleRow, others, photos, writes }) {
  await page.setViewportSize({ width: 1280, height: 900 });
  const clip = {
    url: '/media-files/clip.mp4',
    type: 'video',
    vaultId: 'vault-1',
    sourceUrl: 'https://www.tiktok.com/@a/video/1',
    provenance: { method: 'download', arrivedAt: 1760000000 },
  };
  let detailsFail = false;
  await page.route('**/api/media/media-list**', (route) => {
    if (detailsFail && new URL(route.request().url()).searchParams.get('search') === 'clip.mp4')
      return route.fulfill({ status: 500, json: { error: 'disk error' } });
    return route.fulfill({
      json: {
        files: [clip, { url: '/media-files/other.mp4', type: 'video' }],
        total: 2,
        typeCounts: { image: 0, video: 2 },
        vaultCounts: { vaulted: 0, unvaulted: 2 },
      },
    });
  });
  let favorites = [clip.url];
  await page.route('**/api/media/favorites', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { favorites } });
    assert.deepEqual(route.request().postDataJSON(), { url: clip.url });
    favorites = favorites.length ? [] : [clip.url];
    return route.fulfill({ json: { favorited: favorites.length > 0 } });
  });
  const deletes = [];
  await page.route('**/api/media/media', (route) => {
    deletes.push(route.request().postDataJSON());
    setTo(null);
    return route.fulfill({ json: { success: true } });
  });
  setTo({ state: 'running' });
  await page.goto(`${baseUrl}/library`);
  const sidebar = page.locator('#sidebar');
  const indicator = sidebar.locator('.photo-set-job-open[aria-label$="clip.mp4"]');
  const badge = page.locator('.media-card .photo-set-badge');
  await indicator.getByText('Photo set 25%').waitFor();
  await badge.waitFor();
  assert.equal(await badge.count(), 1);
  assert.equal(
    await page.locator('.media-card:has(.photo-set-badge)').getAttribute('data-url'),
    '/media-files/clip.mp4',
  );
  assert.equal(await badge.getAttribute('aria-label'), 'Photo set 25%');

  // Finishing shows up by itself; one click goes to the photos.
  setTo({ state: 'ready', photos });
  await indicator.getByText('3 photos to review').waitFor();
  assert.equal(await badge.getAttribute('aria-label'), '3 photos to review');
  await page.locator('#sidebar-toggle').click();
  await indicator.locator('img').waitFor();
  await indicator.click();
  const viewer = page.getByRole('dialog', { name: 'Media viewer' });
  const panel = viewer.getByRole('region', { name: 'Photo set' });
  await panel.getByRole('button', { name: 'Save 3 photos' }).waitFor();

  // Dealing with the set clears both marks at once.
  await panel.getByRole('button', { name: 'Discard' }).click();
  await indicator.waitFor({ state: 'detached' });
  await badge.waitFor({ state: 'detached' });
  await viewer.getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('#sidebar-toggle').click();

  // Nothing to review: it can be dismissed without opening the video.
  setTo({ state: 'failed', error: 'face detection failed: timeout' });
  await page.reload();
  await indicator.getByText('Photo set failed').waitFor();
  assert.match(await indicator.getAttribute('title'), /face detection failed: timeout/);
  await sidebar.getByRole('button', { name: 'Dismiss photo set' }).click();
  await indicator.waitFor({ state: 'detached' });
  assert.deepEqual(
    [writes.at(-1).method, writes.at(-1).pathname],
    ['DELETE', '/api/media/photo-sets/set-2'],
  );

  // Choosing a failed set shows why it failed; only "Try again" reruns it.
  setTo({ state: 'failed', error: 'face detection failed: timeout' });
  await page.reload();
  let writesBefore = writes.length;
  await indicator.click();
  await panel.getByText('Could not make a photo set: face detection failed: timeout').waitFor();
  assert.equal(writes.length, writesBefore, 'opening a failed set must not restart it');
  await panel.getByRole('button', { name: 'Try again' }).click();
  await panel.getByRole('progressbar').waitFor();
  assert.equal(writes.at(-1).method, 'POST');
  await viewer.getByRole('button', { name: 'Close', exact: true }).click();

  // A row for a set that is gone says so instead of starting a new run, which
  // could replace a finished set of another video.
  setTo(null);
  setStaleRow({ state: 'ready', photos });
  await page.reload();
  writesBefore = writes.length;
  await indicator.click();
  await panel.getByRole('alert').getByText('This photo set is gone.').waitFor();
  assert.equal(writes.length, writesBefore, 'a stale row must not start a run');
  setStaleRow(null);
  await panel.getByRole('button', { name: 'Make a new set' }).click();
  await panel.getByRole('progressbar').waitFor();
  assert.equal(writes.length, writesBefore + 1);
  await viewer.getByRole('button', { name: 'Close', exact: true }).click();

  // The video opens with its details and the usual actions.
  setTo({ state: 'ready', photos });
  await page.reload();
  await indicator.click();
  await panel.getByRole('button', { name: 'Save 3 photos' }).waitFor();
  await viewer.getByRole('button', { name: 'Remove from favorites' }).click();
  await viewer.getByRole('button', { name: 'Add to favorites' }).waitFor();
  await viewer.getByRole('button', { name: 'Show details' }).click();
  await viewer.getByText('Method: Download').waitFor();
  await viewer.getByRole('link', { name: /View on TikTok/ }).waitFor();
  page.once('dialog', (dialog) => dialog.accept());
  await viewer.getByRole('button', { name: 'Delete media' }).click();
  await viewer.waitFor({ state: 'hidden' });
  assert.deepEqual(deletes, [{ url: clip.url }]);
  // The next check is 15 s away: the delete itself has to clear the row.
  await indicator.waitFor({ state: 'detached', timeout: 2000 });

  // Details that did not load are not shown as unknown ones.
  setTo({ state: 'ready', photos });
  await page.reload();
  detailsFail = true;
  await indicator.click();
  await panel.getByRole('button', { name: 'Save 3 photos' }).waitFor();
  await viewer.getByRole('button', { name: 'Show details' }).click();
  await viewer.getByText('Details could not be loaded.').waitFor();
  assert.equal(await viewer.getByText('Arrival date unknown').count(), 0);
  await viewer.getByRole('button', { name: 'Close', exact: true }).click();
  detailsFail = false;

  // Locking the Vault hides it without waiting for the next check.
  await page.reload();
  await indicator.waitFor();
  setTo(null);
  await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
  await indicator.waitFor({ state: 'detached', timeout: 2000 });

  await runQueueScenario(page, { setTo, others, photos, writes });

  // Unlocking it shows the set at once.
  let unlocked = false;
  await page.route('**/api/vault/status', (route) =>
    route.fulfill({ json: { configured: true, unlocked } }),
  );
  await page.route('**/api/vault/unlock', (route) => {
    unlocked = true;
    setTo({ state: 'ready', photos });
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/media/vault/persons', (route) =>
    route.fulfill({ json: { persons: [] } }),
  );
  await page.goto(`${baseUrl}/vault`);
  await page.getByLabel('Vault password').fill('fixture');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await indicator.waitFor({ timeout: 2000 });

  // Signing back in must not show what the last session saw, even when the
  // server does not answer.
  await page.route('**/api/media/photo-sets/current', (route) =>
    route.fulfill({ status: 500, json: { error: 'down' } }),
  );
  await page.evaluate(() => {
    window.dispatchEvent(new Event('rollcall-auth-lost'));
  });
  await sidebar.waitFor({ state: 'detached' });
  await page.route('**/api/auth/login', (route) => route.fulfill({ json: { ok: true } }));
  await page.locator('#shell-password, #shell-token').fill('fixture-token');
  const checked = page.waitForResponse('**/api/media/photo-sets/current');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await sidebar.waitFor();
  await checked;
  assert.equal(await indicator.count(), 0, 'the previous session must not show through');
}

// Several sets at once: one row and one badge each, and a way out of the queue.
async function runQueueScenario(page, { setTo, others, photos, writes }) {
  const queued = (id) => ({ id, state: 'queued', done: 0, total: 0, error: null, photos: [] });
  setTo({ state: 'running' });
  others.set('/media-files/other.mp4', queued('set-3'));
  for (let i = 4; i < 9; i++) others.set(`/media-files/more-${i}.mp4`, queued(`set-${i}`));
  await page.reload();
  const list = page.locator('#sidebar').getByRole('list', { name: 'Photo sets' });
  const rows = list.getByRole('listitem');
  const row = rows.filter({ hasText: 'other.mp4' });
  await row.getByText('Photo set queued').waitFor();
  assert.equal(await rows.count(), 7);
  assert.deepEqual(
    await page
      .locator('.media-card .photo-set-badge')
      .evaluateAll((badges) => badges.map((badge) => badge.getAttribute('aria-label'))),
    ['Photo set 25%', 'Photo set queued'],
  );
  const { height } = await list.boundingBox();
  assert(height <= 200, `a long queue must scroll, not grow to ${height}px`);

  // The panel says why nothing happens yet, and carries on when its turn comes.
  await row.getByRole('button', { name: /^Photo set queued/ }).click();
  const viewer = page.getByRole('dialog', { name: 'Media viewer' });
  const panel = viewer.getByRole('region', { name: 'Photo set' });
  await panel.getByText('In the queue').waitFor();
  others.set('/media-files/other.mp4', { ...queued('set-3'), state: 'ready', photos });
  await panel.getByRole('button', { name: 'Save 3 photos' }).waitFor();
  await viewer.getByRole('button', { name: 'Close', exact: true }).click();
  await row.getByText('3 photos to review').waitFor();
  assert.equal(await row.getByRole('button').count(), 1, 'photos are not dismissed unseen');

  const waiting = rows.filter({ hasText: 'more-4.mp4' });
  await waiting.getByRole('button', { name: 'Remove from queue: more-4.mp4' }).click();
  await waiting.waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 6);
  assert.equal(writes.at(-1).pathname, '/api/media/photo-sets/set-4');
  others.clear();
  setTo(null);
}

module.exports = { runPhotoSetScenarios };
