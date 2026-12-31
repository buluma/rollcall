'use strict';
/* global document, window, HTMLMediaElement */
const assert = require('assert');

// Library "Smart" (CLIP) search: the toggle switches /media-list into
// similarity ranking, keeps that order on screen, and degrades to a
// message next to the search box when the sidecar is down (the fixture
// server points ROLLCALL_SIDECAR_URL at a dead port).
async function runSmartSearchScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const listRequests = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/media/media-list' && url.searchParams.get('limit') !== '1') {
        listRequests.push(url.searchParams);
      }
    });
    const lastList = () => listRequests.at(-1);
    const searchBox = page.getByRole('searchbox', { name: 'Search media' });
    const toggle = page.getByRole('button', { name: 'Smart', exact: true });
    const status = page.locator('#smart-search-status');

    // Sidecar down: the request goes out as a smart search, and the failure
    // shows next to the search box rather than as a page error.
    await page.goto(`${baseUrl}/library`);
    await searchBox.fill('red dress');
    await page.waitForTimeout(500);
    await toggle.click();
    await status.getByText('Smart search is unavailable right now').waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(lastList().get('smart'), '1');
    assert.equal(lastList().get('search'), 'red dress');
    assert.equal(await page.getByRole('alert').count(), 0);

    // The choice survives a reload, like the other Library browse state.
    await page.reload();
    await page.getByRole('button', { name: 'Smart', exact: true, pressed: true }).waitFor();
    await page.waitForFunction(
      () => document.getElementById('photo-search')?.value === 'red dress',
    );

    // Turning it off goes back to plain caption/name search.
    await toggle.click();
    await page.waitForFunction(() => !document.getElementById('smart-search-status'));
    await page.waitForTimeout(300);
    assert.equal(lastList().has('smart'), false);

    // Sidecar up (mocked): results keep the server's similarity order, no
    // sort is sent, and partial coverage is called out.
    let realFiles = [];
    await page.route('**/api/media/media-list?*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('smart') !== '1') return route.continue();
      if (!realFiles.length) {
        const plain = new URL(url);
        plain.searchParams.delete('smart');
        plain.searchParams.delete('search');
        realFiles = (await (await route.fetch({ url: plain.toString() })).json()).files;
      }
      const ranked = [...realFiles]
        .reverse()
        .map((file, i) => ({ ...file, score: 0.3 - i * 0.01 }));
      return route.fulfill({
        json: {
          files: ranked,
          total: ranked.length,
          offset: 0,
          limit: ranked.length,
          vaultCounts: { vaulted: 0, unvaulted: ranked.length },
          typeCounts: {},
          smart: { embedded: 1, total: ranked.length + 1 },
        },
      });
    });
    await toggle.click();
    await status.getByText(/Smart search covers 1 of \d+ items so far/).waitFor();
    assert.equal(lastList().has('sort'), false);
    const shownOrder = await page.$$eval('#media-grid .media-card[data-url]', (cards) =>
      cards.map((card) => card.getAttribute('data-url')),
    );
    assert.deepEqual(
      shownOrder,
      [...realFiles].reverse().map((file) => file.url),
    );
  } finally {
    await context.close();
  }
  await runSceneMatchScenario(browser, signIn, baseUrl, { width: 1280, height: 800 });
  await runSceneMatchScenario(browser, signIn, baseUrl, { width: 390, height: 844 });
}

// A long video found by a scene that its thumbnail does not show (RC-163) has a
// button that opens it there, and ?scenes=0 in the address leaves such scenes out.
async function runSceneMatchScenario(browser, signIn, baseUrl, viewport) {
  const context = await browser.newContext({ viewport });
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      window.__seeks = [];
      const proto = HTMLMediaElement.prototype;
      let now = 0;
      proto.play = () => Promise.resolve();
      proto.pause = () => {};
      Object.defineProperty(proto, 'readyState', { configurable: true, get: () => 1 });
      Object.defineProperty(proto, 'duration', { configurable: true, get: () => 200 });
      Object.defineProperty(proto, 'currentTime', {
        configurable: true,
        get: () => now,
        set(value) {
          now = value;
          // Moving over a card scrubs its own preview; only the viewer's seeks count.
          if (!this.closest('.media-card')) window.__seeks.push(value);
        },
      });
    });
    const video = { url: '/media-files/long.mp4', type: 'video', createdAt: 1735689600 };
    const other = { url: '/media-files/other.mp4', type: 'video', createdAt: 1735689500 };
    await page.route('**/api/media/media-list?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get('smart') !== '1') return route.continue();
      const scene = params.get('scenes') === '0' ? {} : { sceneMatch: { t: 83.4 } };
      const files = [
        { ...video, score: 0.3, ...scene },
        { ...other, score: 0.28 },
      ];
      return route.fulfill({
        json: {
          files,
          total: files.length,
          offset: 0,
          limit: 60,
          vaultCounts: { vaulted: 0, unvaulted: files.length },
          typeCounts: { image: 0, video: files.length },
        },
      });
    });
    const card = page.locator(`.media-card[data-url="${video.url}"]`);
    const jump = card.getByRole('button', {
      name: 'Play long.mp4 from 1:23, the scene that matches',
    });
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });

    await page.goto(`${baseUrl}/library?search=red+dress&smart=1`);
    await jump.waitFor();
    assert.equal((await jump.textContent()).trim(), '▶ 1:23');
    assert.equal(await page.locator('.media-text-match-jump').count(), 1);
    const box = await jump.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'the button is on screen');
    await jump.click();
    await viewer.waitFor();
    await page.waitForFunction(() => window.__seeks.includes(83.4));
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });

    // The card itself still opens at the start.
    await page.evaluate(() => {
      window.__seeks = [];
    });
    await card.getByRole('button', { name: 'Open video long.mp4' }).click();
    await viewer.locator('video').waitFor();
    const seeks = await page.evaluate(() => window.__seeks);
    assert.equal(
      seeks.some((value) => value > 0),
      false,
      `unexpected seek: ${seeks}`,
    );

    // Another search keeps the comparison on.
    await page.goto(`${baseUrl}/library?search=red+dress&smart=1&scenes=0`);
    await card.waitFor();
    assert.equal(await page.locator('.media-text-match-jump').count(), 0);
    const next = page.waitForRequest((request) => request.url().includes('search=blue'));
    await page.getByRole('searchbox', { name: 'Search media' }).fill('blue');
    assert.equal(new URL((await next).url()).searchParams.get('scenes'), '0');
    await page.waitForURL(/scenes=0.*search=blue/);
  } finally {
    await context.close();
  }
}

module.exports = { runSmartSearchScenarios };
