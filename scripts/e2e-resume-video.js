'use strict';
/* global window, HTMLMediaElement, sessionStorage */
const assert = require('assert');
const { Database } = require('bun:sqlite');
const { createWatchPositionStore } = require('../lib/watchPositionStore');

// RC-197: a longer video goes on where it was left, and can be started over.
// What is opened at a moment of its own is not touched by that.
async function runResumeVideoScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    // The fixture has no playable video, so it has a length and a time of its own.
    await page.addInitScript(() => {
      const proto = HTMLMediaElement.prototype;
      const times = new WeakMap();
      proto.play = () => Promise.resolve();
      proto.pause = () => {};
      Object.defineProperty(proto, 'readyState', { configurable: true, get: () => 1 });
      Object.defineProperty(proto, 'duration', { configurable: true, get: () => 600 });
      Object.defineProperty(proto, 'currentTime', {
        configurable: true,
        get() {
          return times.get(this) ?? 0;
        },
        set(value) {
          times.set(this, value);
          this.dispatchEvent(new Event('seeking'));
        },
      });
    });
    // Playwright does not see what a page sends while it goes away, so the page notes it.
    await page.addInitScript(() => {
      const { fetch } = window;
      window.fetch = (url, options) => {
        if (options?.keepalive) sessionStorage.setItem('kept', `${options.method} ${options.body}`);
        return fetch(url, options);
      };
    });
    // The fixture has no video file either, so the server's own store answers here.
    const store = createWatchPositionStore(new Database(':memory:'));
    const saves = [];
    const asked = [];
    await page.route('**/api/media/watch-position**', (route) => {
      const request = route.request();
      if (request.method() !== 'PUT') {
        const url = new URL(request.url()).searchParams.get('url');
        asked.push(url);
        return route.fulfill({ json: { position: store.get(url) } });
      }
      const { url, position, duration } = request.postDataJSON();
      saves.push(position);
      store.set(url, position, duration);
      return route.fulfill({ json: { ok: true } });
    });
    let item = { url: '/media-files/clip.mp4', type: 'video', distance: 0 };
    await page.route('**/api/media/similar-shots**', (route) =>
      route.fulfill({
        json: { state: 'complete', offset: 0, groupCount: 1, groups: [{ files: [item] }] },
      }),
    );
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    const video = viewer.locator('video');
    const notice = viewer.getByText('Continuing from');
    const time = () => video.evaluate((element) => element.currentTime);
    const answered = () =>
      page.waitForResponse((response) => response.url().includes('/watch-position?'));
    const saved = () =>
      page.waitForResponse(
        (response) =>
          response.url().includes('/watch-position') && response.request().method() === 'PUT',
      );
    const open = async () => {
      await page.goto(`${baseUrl}/maintenance`);
      await page
        .locator('summary')
        .filter({ hasText: /^Similar shots$/ })
        .click();
      await page.locator('.similar-shot-group button').first().click();
      await video.waitFor();
    };
    const playTo = (at) =>
      video.evaluate((element, seconds) => {
        element.currentTime = seconds;
        element.dispatchEvent(new Event('timeupdate'));
      }, at);

    // The first time it starts at the beginning. Closing it saves where it was.
    let response = answered();
    await open();
    assert.deepEqual(await (await response).json(), { position: null });
    assert.equal(await time(), 0);
    let save = saved();
    await playTo(190);
    await save;
    save = saved();
    await video.evaluate((element) => (element.currentTime = 192.4));
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    assert.equal((await save).status(), 200);
    assert.deepEqual(saves, [190, 192.4]);

    // The next time it goes on from there, and says so.
    await open();
    await notice.getByText('Continuing from 3:12').waitFor();
    assert.equal(await time(), 192.4);
    await viewer.getByRole('button', { name: 'Start over' }).click();
    await notice.waitFor({ state: 'detached' });
    assert.equal(await time(), 0);
    save = saved();
    await page.keyboard.press('Escape');
    await save;
    response = answered();
    await open();
    assert.deepEqual(await (await response).json(), { position: null });

    // Leaving the page counts as well, and the end starts from the beginning.
    save = saved();
    await playTo(300);
    await save;
    await video.evaluate((element) => (element.currentTime = 305));
    await page.goto(`${baseUrl}/albums`);
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem('kept')),
      `PUT ${JSON.stringify({ url: item.url, position: 305, duration: 600 })}`,
    );
    store.set(item.url, 305, 600);
    await open();
    await notice.getByText('Continuing from 5:05').waitFor();
    save = saved();
    await playTo(590);
    await save;
    response = answered();
    await open();
    assert.deepEqual(await (await response).json(), { position: null });

    // One that is opened at a moment stays there, and saves nothing.
    save = saved();
    await playTo(200);
    await save;
    item = { ...item, startTime: 12 };
    asked.length = saves.length = 0;
    await open();
    await page.waitForFunction(() => window.document.querySelector('video')?.currentTime === 12);
    await playTo(100);
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await page.waitForTimeout(300);
    assert.deepEqual([asked, saves], [[], []]);

    // Nor does a preview under the pointer.
    await page.route('**/api/media/media-list?*', (route) =>
      route.fulfill({
        json: { files: [{ url: item.url, type: 'video' }], total: 1, typeCounts: { video: 1 } },
      }),
    );
    await page.goto(`${baseUrl}/library`);
    const card = page.locator('.media-card .media-thumb.is-video').first();
    await card.hover();
    await card.locator('video').waitFor({ state: 'attached' });
    await page.waitForTimeout(500);
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    assert.deepEqual([asked, saves], [[], []]);
  } finally {
    await context.close();
  }
}
module.exports = { runResumeVideoScenarios };
