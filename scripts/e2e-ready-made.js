'use strict';
/* global window, document, HTMLMediaElement */
const assert = require('node:assert/strict');

// Collections that fill themselves (RC-199): what the Albums page lists, and how
// each one opens in the Library. What belongs in them, and what a locked Vault
// hides, is covered by bun-tests/readyMade.test.js.
async function runReadyMadeScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    await signIn(context);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const collections = page.locator('#ready-made-grid a');
    const collection = (name) => collections.filter({ hasText: name });
    const pills = () =>
      page.locator('#library-active-filters .active-filter-pill').allTextContents();
    const card = (name) => page.locator(`.media-card[data-url="/media-files/${name}"]`);

    // The fixture has two small photos, so on the real server these are empty.
    const counted = ['unwatched=1', 'date=on-this-day', 'minSize=10485760', 'minDuration=180'].map(
      (part) =>
        page.waitForResponse(
          (response) => response.url().includes('/media-list?') && response.url().includes(part),
        ),
    );
    const people = page.waitForResponse((response) => response.url().includes('/frequent-people'));
    await page.goto(`${baseUrl}/albums`);
    for (const response of [...(await Promise.all(counted)), await people])
      assert.equal(response.status(), 200);
    await page.getByText('No albums yet.', { exact: true }).waitFor();
    for (const name of ['Unwatched videos', 'Largest files', 'Long videos'])
      assert.equal(await collection(name).count(), 0);
    assert.equal(await page.getByText('Frequently appearing people').count(), 0);

    // A library with something for all but one of them.
    const watched = new Set();
    const videos = [
      { name: 'short.mp4', duration: 8 },
      { name: 'minute.mp4', duration: 75 },
      { name: 'long.mp4', duration: 400 },
    ].map(({ name, duration }) => ({
      url: `/media-files/${name}`,
      type: 'video',
      createdAt: 1742040000,
      duration,
      size: 1000,
    }));
    const requests = [];
    const lastOfGallery = () => requests.findLast((params) => params.get('gallery') === '1');
    await page.route('**/api/media/media-list?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      requests.push(params);
      let files = videos.filter(
        ({ url, duration }) =>
          duration >= Number(params.get('minDuration')) &&
          !(params.has('unwatched') && watched.has(url)),
      );
      if (params.has('minSize')) files = [];
      return route.fulfill({
        json: {
          files: files.slice(0, Number(params.get('limit'))),
          total: files.length,
          typeCounts: { image: 0, video: files.length },
        },
      });
    });
    await page.route('**/api/media/frequent-people', (route) =>
      route.fulfill({
        json: { people: [{ id: 'p1', name: 'Smoke Person', faceUrl: null, count: 1234 }] },
      }),
    );
    await page.goto(`${baseUrl}/albums`);
    await collection('Unwatched videos').getByText('3 files').waitFor();
    await collection('Long videos').getByText('1 file', { exact: true }).waitFor();
    assert.equal(await collections.count(), 3);
    assert.equal(await collection('Largest files').count(), 0);
    for (const params of requests) assert.equal(params.has('vault'), false);
    await page.setViewportSize({ width: 390, height: 844 });
    // Nothing sticks out of a narrow window, once the sidebar has moved away.
    await page.waitForFunction(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    );
    await page.setViewportSize({ width: 1280, height: 900 });

    // The search box covers them too.
    await page.locator('#album-search').fill('long');
    await collection('Unwatched videos').waitFor({ state: 'detached' });
    assert.equal(await collections.count(), 1);
    await page.locator('#album-search').fill('');

    // Unwatched opens with a filter that shows, and can be narrowed.
    await page.evaluate(() => {
      const proto = HTMLMediaElement.prototype;
      // The fixture has no playable video, so it has a length and a time of its own.
      const times = new WeakMap();
      proto.play = () => Promise.resolve();
      Object.defineProperty(proto, 'readyState', { configurable: true, get: () => 1 });
      Object.defineProperty(proto, 'duration', { configurable: true, get: () => 8 });
      Object.defineProperty(proto, 'currentTime', {
        configurable: true,
        get() {
          return times.get(this) ?? 0;
        },
        set(value) {
          times.set(this, value);
        },
      });
    });
    await page.route('**/api/media/tags?albumBrowse=1', (route) =>
      route.fulfill({ json: { tags: [{ tag: '#mixed', count: 3 }] } }),
    );
    await collection('Unwatched videos').click();
    await page.waitForURL(`${baseUrl}/albums/browse?unwatched=1`);
    await card('short.mp4').waitFor();
    assert.deepEqual(await pills(), ['Unwatched videos×']);

    assert.equal(
      await page.locator('.sidebar-item[href="/albums"]').getAttribute('aria-current'),
      'page',
    );
    await page.keyboard.press('/');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'photo-search');
    await page.keyboard.press('Tab');
    // A short video is reported once when it gets near its end, and leaves the list.
    const saves = [];
    await page.route('**/api/media/watch-position**', (route) => {
      const { url, position, duration } = route.request().postDataJSON();
      saves.push([url, position, duration]);
      watched.add(url);
      return route.fulfill({ json: { ok: true, finished: true } });
    });
    await card('short.mp4').getByRole('button', { name: 'Open video short.mp4' }).click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    const playTo = (at) =>
      viewer.locator('video').evaluate((element, seconds) => {
        element.currentTime = seconds;
        element.dispatchEvent(new window.Event('timeupdate'));
      }, at);
    for (const time of [3, 7.5, 7.9, 0.2, 7.6]) await playTo(time);
    await card('short.mp4').waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    assert.deepEqual(saves, [['/media-files/short.mp4', 7.5, 8]]);
    assert.equal(await page.locator('.media-card').count(), 2);

    await page.locator('summary[aria-controls="library-panel-0"]').click();
    await page.getByRole('button', { name: '#mixed (3)' }).waitFor();
    await page.locator('summary[aria-controls="library-panel-2"]').click();
    await page.locator('#saved-collection').waitFor();
    await page.locator('summary[aria-controls="library-panel-2"]').click();
    const lengths = page.getByRole('group', { name: 'Video length' });
    await lengths.getByRole('button', { name: 'Over 3 min' }).click();
    await page.waitForURL(`${baseUrl}/albums/browse?unwatched=1&minSec=180`);
    await card('minute.mp4').waitFor({ state: 'detached' });
    await lengths.getByRole('button', { name: 'Over 1 min' }).click();
    await card('minute.mp4').waitFor();
    assert.deepEqual(await pills(), ['Unwatched videos×', 'Longer than 1:00×']);
    assert.equal(lastOfGallery().has('vault'), false);
    assert.equal(lastOfGallery().get('albumBrowse'), '1');
    // Library filters still persist independently of the album gallery.
    await page.goto(`${baseUrl}/library?unwatched=1&minSec=60`);
    await card('minute.mp4').waitFor();
    assert.equal(lastOfGallery().get('vault'), 'unvaulted');
    // A saved collection cannot hold these, and says so.
    await page.locator('summary[aria-controls="library-panel-2"]').click();
    await page.getByText('Clear person, favorite, length and unwatched filters').waitFor();

    // Both are remembered, and go one by one.
    await page.goto(`${baseUrl}/library`);
    await page.waitForURL(`${baseUrl}/library?unwatched=1&minSec=60`);
    await page.getByRole('button', { name: 'Remove filter: Longer than 1:00' }).click();
    await page.waitForURL(`${baseUrl}/library?unwatched=1`);
    await page.getByRole('button', { name: 'Remove filter: Unwatched videos' }).click();
    await card('short.mp4').waitFor();
    await page.waitForURL(`${baseUrl}/library`);

    // The others open the same way, each with its own filters only.
    await page.goto(`${baseUrl}/albums`);
    await collection('On this day').click();
    await page.waitForURL(`${baseUrl}/albums/browse?date=on-this-day`);
    await card('short.mp4').waitFor();
    assert.deepEqual(await pills(), ['Date: On this day×']);
    const asked = lastOfGallery();
    assert.equal(asked.get('date'), 'on-this-day');
    assert.equal(
      asked.get('timeZone'),
      await page.evaluate(() => new window.Intl.DateTimeFormat().resolvedOptions().timeZone),
    );
    await page.goto(`${baseUrl}/albums`);
    await collection('Long videos').click();
    await page.waitForURL(`${baseUrl}/albums/browse?minSec=180`);
    await card('long.mp4').waitFor();
    assert.deepEqual(await pills(), ['Longer than 3:00×']);
    await page.goto(`${baseUrl}/albums`);
    await page.getByRole('link', { name: 'Smoke Person 1,234 files' }).click();
    await page.waitForURL(`${baseUrl}/albums/browse?person=p1`);
    await page.getByRole('button', { name: 'Remove filter: Smoke Person' }).waitFor();
    assert.equal(lastOfGallery().get('person'), 'p1');

    // Locking from a different tab must clear private names even while Albums stays mounted.
    const vault = await context.newPage();
    let locked = false;
    await vault.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: !locked } }),
    );
    await vault.route('**/api/vault/lock', (route) => {
      locked = true;
      return route.fulfill({ json: { ok: true } });
    });
    await vault.goto(`${baseUrl}/vault`);
    await page.goto(`${baseUrl}/albums`);
    const privatePerson = page.getByRole('link', { name: 'Smoke Person 1,234 files' });
    await privatePerson.waitFor();
    await page.route('**/api/media/frequent-people', (route) =>
      route.fulfill({ json: { people: [] } }),
    );
    await vault.locator('#vault-lock-btn').click();
    await privatePerson.waitFor({ state: 'detached', timeout: 4000 });
    // An already open person filter should pick up the unlocked name.
    await page.route('**/api/media/persons-names?albumBrowse=1', (route) =>
      route.fulfill({ json: { persons: locked ? [] : [{ id: 'p1', name: 'Private Person' }] } }),
    );
    const names = page.waitForResponse('**/api/media/persons-names?albumBrowse=1');
    await page.goto(`${baseUrl}/albums/browse?person=p1`);
    await (await names).finished();
    await page
      .getByRole('button', { name: 'Remove filter: Selected person' })
      .waitFor({ timeout: 4000 });
    locked = false;
    await vault.evaluate(() =>
      window.localStorage.setItem('rollcall-vault-event', 'unlocked:test'),
    );
    await page
      .getByRole('button', { name: 'Remove filter: Private Person' })
      .waitFor({ timeout: 4000 });
    await vault.close();

    // Session expiry has no storage event. Recheck visibility on returning to Albums.
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: !locked } }),
    );
    await page.route('**/api/media/frequent-people', (route) =>
      route.fulfill({ json: { people: [{ id: 'p1', name: 'Smoke Person', count: 1234 }] } }),
    );
    await page.goto(`${baseUrl}/albums`);
    await privatePerson.waitFor();
    await page.route('**/api/media/frequent-people', (route) =>
      route.fulfill({ json: { people: [] } }),
    );
    locked = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await privatePerson.waitFor({ state: 'detached', timeout: 4000 });

    // A failure is said, and does not take the other albums away.
    await page.route('**/api/media/frequent-people', (route) =>
      route.fulfill({ status: 500, json: { error: 'disk full' } }),
    );
    await page.goto(`${baseUrl}/albums`);
    await page.getByText('Could not load the ready-made collections: disk full').waitFor();
    await page.getByText('No albums yet.', { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

module.exports = { runReadyMadeScenarios };
