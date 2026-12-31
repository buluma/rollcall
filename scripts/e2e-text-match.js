'use strict';
/* global window, HTMLMediaElement */
const assert = require('assert');

// Jump to the Match (RC-73): a plain Library search shows where its text was
// seen on screen, and a video hit's timestamp opens the viewer at that moment.
async function runTextMatchScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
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
      Object.defineProperty(proto, 'duration', { configurable: true, get: () => 60 });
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
    const files = [
      {
        url: '/media-files/clip.mp4',
        type: 'video',
        createdAt: 1735689600,
        textMatch: { t: 4, snippet: 'POV: dinner at 7:30' },
      },
      {
        url: '/media-files/sign.jpg',
        type: 'image',
        createdAt: 1735689500,
        textMatch: { t: null, snippet: 'DINNER SPECIALS' },
      },
      { url: '/media-files/caption.jpg', type: 'image', createdAt: 1735689400 },
    ];
    await page.route('**/api/media/media-list?*', (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('search') !== 'dinner') return route.continue();
      return route.fulfill({
        json: {
          files,
          total: files.length,
          offset: 0,
          limit: 60,
          vaultCounts: { vaulted: 0, unvaulted: files.length },
          typeCounts: { image: 2, video: 1 },
        },
      });
    });

    await page.goto(`${baseUrl}/library`);
    await page.getByRole('searchbox', { name: 'Search media' }).fill('dinner');
    const videoCard = page.locator('.media-card[data-url="/media-files/clip.mp4"]');
    await videoCard.getByText('“POV: dinner at 7:30”').waitFor();
    const photoCard = page.locator('.media-card[data-url="/media-files/sign.jpg"]');
    await photoCard.getByText('“DINNER SPECIALS”').waitFor();
    // A photo has no moment to jump to, and a caption-only hit shows no snippet.
    assert.equal(await photoCard.locator('.media-text-match-jump').count(), 0);
    assert.equal(
      await page
        .locator('.media-card[data-url="/media-files/caption.jpg"] .media-text-match')
        .count(),
      0,
    );

    const jump = videoCard.getByRole('button', {
      name: 'Play clip.mp4 from 0:04, where this text appears',
    });
    assert.equal((await jump.textContent()).trim(), '▶ 0:04');
    await jump.click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    await viewer.waitFor();
    await page.waitForFunction(() => window.__seeks.includes(4));
    await page.keyboard.press('Escape');

    // Opening the card itself plays from the start as before.
    await page.evaluate(() => {
      window.__seeks = [];
    });
    await videoCard.getByRole('button', { name: 'Open video clip.mp4' }).click();
    await viewer.waitFor();
    await viewer.locator('video').waitFor();
    // Grid hover previews rewind cards to 0 as the pointer moves; only a
    // forward seek would mean the viewer jumped.
    const seeks = await page.evaluate(() => window.__seeks);
    assert.equal(
      seeks.some((value) => value > 0),
      false,
      `unexpected seek: ${seeks}`,
    );
  } finally {
    await context.close();
  }
}
module.exports = { runTextMatchScenarios };
