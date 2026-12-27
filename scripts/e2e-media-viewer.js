'use strict';
/* global document, window, HTMLMediaElement */
const assert = require('assert');

// The SvelteKit media viewer core: what the legacy lightbox did for opening,
// navigating, keyboard and focus handling, video playback and the always-on
// actions, exercised through the pages that open it with no extra options.
async function runMediaViewerScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    // The fixture has no playable video: record play()/pause() instead.
    await page.addInitScript(() => {
      window.__media = { plays: 0, pauses: 0 };
      HTMLMediaElement.prototype.play = function play() {
        window.__media.plays += 1;
        return Promise.resolve();
      };
      HTMLMediaElement.prototype.pause = function pause() {
        window.__media.pauses += 1;
      };
    });
    const legacyScripts = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (['/common.js', '/lightbox.js'].includes(pathname)) legacyScripts.push(pathname);
    });
    const files = [
      { url: '/media-files/first.jpg', distance: 0, sourceUrl: 'https://example.com/post/1' },
      { url: '/media-files/clip.mp4', type: 'video', distance: 3 },
      { url: '/media-files/second%20shot.jpg', distance: 5 },
    ];
    await page.route('**/api/media/similar-shots**', (route) =>
      route.fulfill({
        json: {
          state: 'complete',
          offset: 0,
          groupCount: 1,
          groups: [{ files }],
        },
      }),
    );

    await page.goto(`${baseUrl}/maintenance`);
    await page
      .locator('summary')
      .filter({ hasText: /^Similar shots$/ })
      .click();
    const opener = page.locator('.similar-shot-group button').first();
    await opener.click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    await viewer.waitFor();
    const counter = viewer.locator('.lightbox-counter');
    assert.equal(await counter.textContent(), '1 / 3');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Close',
    );
    assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden');
    assert.equal(await viewer.getByRole('button', { name: 'Previous' }).isDisabled(), true);

    // Always-on actions for the current file.
    const download = viewer.getByRole('link', { name: 'Download' });
    assert.equal(await download.getAttribute('href'), '/media-files/first.jpg');
    assert.equal(await download.getAttribute('download'), 'first.jpg');
    assert.equal(
      await viewer.getByRole('link', { name: 'Open original or source' }).getAttribute('href'),
      'https://example.com/post/1',
    );

    // Keyboard navigation; a video autoplays and is stopped when left.
    await page.keyboard.press('ArrowRight');
    assert.equal(await counter.textContent(), '2 / 3');
    await viewer.locator('video.lightbox-media').waitFor();
    await page.waitForFunction(() => window.__media.plays > 0);
    const pausesBefore = await page.evaluate(() => window.__media.pauses);
    await page.keyboard.press('k');
    await page.waitForFunction(
      (before) => window.__media.plays > 1 || window.__media.pauses > before,
      pausesBefore,
    );
    await page.keyboard.press('n');
    assert.equal(await counter.textContent(), '3 / 3');
    assert.equal(await viewer.locator('video').count(), 0);
    assert.equal(await viewer.getByRole('button', { name: 'Next' }).isDisabled(), true);
    // The download name is the decoded file name.
    assert.equal(await download.getAttribute('download'), 'second shot.jpg');
    await page.keyboard.press('p');
    assert.equal(await counter.textContent(), '2 / 3');
    // On a video the arrows belong to the clip, even before it can seek.
    await page.keyboard.press('ArrowLeft');
    assert.equal(await counter.textContent(), '2 / 3');
    await page.keyboard.press('ArrowRight');
    assert.equal(await counter.textContent(), '2 / 3');
    await page.keyboard.press('p');
    assert.equal(await counter.textContent(), '1 / 3');

    // Tab stays inside the viewer.
    await viewer.getByRole('button', { name: 'Close' }).focus();
    await page.keyboard.press('Tab');
    assert.equal(
      await page.evaluate(() => Boolean(document.activeElement?.closest('.lightbox'))),
      true,
    );
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Shift+Tab');
    assert.equal(
      await page.evaluate(() => Boolean(document.activeElement?.closest('.lightbox'))),
      true,
    );

    // Escape closes and gives focus back to what opened it.
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    assert.equal(await opener.evaluate((node) => node === document.activeElement), true);
    assert.equal(await page.evaluate(() => document.body.style.overflow), '');

    // A click on the backdrop closes too.
    await opener.click();
    await viewer.waitFor();
    await viewer.click({ position: { x: 5, y: 300 } });
    await viewer.waitFor({ state: 'hidden' });

    // "Reveal in Library" closes the viewer and reveals the file.
    await opener.click();
    await viewer.getByRole('link', { name: 'Reveal in Library' }).click();
    await page.waitForURL((url) => url.pathname === '/library');
    await viewer.waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () => document.getElementById('photo-search')?.value === 'first.jpg',
    );

    // Duplicates opens a single reverse-search match the same way.
    await page.route('**/api/media/reverse-search', (route) =>
      route.fulfill({
        json: {
          matches: [
            {
              mediaUrl: '/media-files/first.jpg',
              mediaType: 'image',
              sourceUrl: 'https://example.com/post/1',
              evidence: [],
            },
          ],
        },
      }),
    );
    await page.goto(`${baseUrl}/duplicates`);
    await page
      .locator('form.reverse-form')
      .first()
      .locator('input[type="file"]')
      .setInputFiles({ name: 'q.png', mimeType: 'image/png', buffer: Buffer.from('fixture') });
    await page.getByRole('button', { name: 'Search images' }).click();
    await page.getByRole('button', { name: 'Open matched image' }).click();
    await viewer.waitFor();
    assert.equal(await counter.isHidden(), true);
    assert.equal(await viewer.getByRole('button', { name: 'Next' }).count(), 0);
    await page.keyboard.press('Escape');

    assert.deepEqual(legacyScripts, [], 'these pages should not load the legacy viewer');

    // A viewer item with startTime opens the clip at that moment and pauses at endTime.
    const rangePage = await context.newPage();
    await rangePage.addInitScript(() => {
      window.__range = { seeks: [], pauses: 0 };
      const proto = HTMLMediaElement.prototype;
      let now = 0;
      proto.play = () => Promise.resolve();
      proto.pause = () => {
        window.__range.pauses += 1;
      };
      Object.defineProperty(proto, 'readyState', { configurable: true, get: () => 1 });
      Object.defineProperty(proto, 'duration', { configurable: true, get: () => 60 });
      Object.defineProperty(proto, 'currentTime', {
        configurable: true,
        get: () => now,
        set(value) {
          now = value;
          window.__range.seeks.push(value);
        },
      });
    });
    await rangePage.route('**/api/media/similar-shots**', (route) =>
      route.fulfill({
        json: {
          state: 'complete',
          offset: 0,
          groupCount: 1,
          groups: [
            {
              files: [
                {
                  url: '/media-files/clip.mp4',
                  type: 'video',
                  distance: 0,
                  startTime: 12,
                  endTime: 15,
                },
              ],
            },
          ],
        },
      }),
    );
    await rangePage.goto(`${baseUrl}/maintenance`);
    await rangePage
      .locator('summary')
      .filter({ hasText: /^Similar shots$/ })
      .click();
    await rangePage.locator('.similar-shot-group button').first().click();
    const rangeVideo = rangePage.locator('.lightbox video');
    await rangeVideo.waitFor();
    await rangePage.waitForFunction(() => window.__range.seeks.includes(12));
    const pausesBeforeEnd = await rangePage.evaluate(() => window.__range.pauses);
    await rangeVideo.evaluate((video) => {
      video.currentTime = 15;
      video.dispatchEvent(new Event('timeupdate'));
    });
    assert.equal(await rangePage.evaluate(() => window.__range.pauses), pausesBeforeEnd + 1);

    // Number keys jump by tenths of the clip, also while the seek bar has focus.
    const lastSeek = () => rangePage.evaluate(() => window.__range.seeks.at(-1));
    await rangePage.keyboard.press('5');
    assert.equal(await lastSeek(), 30);
    // Arrow keys step 5 seconds.
    await rangePage.keyboard.press('ArrowRight');
    assert.equal(await lastSeek(), 35);
    await rangePage.keyboard.press('ArrowLeft');
    assert.equal(await lastSeek(), 30);
    await rangePage.locator('.lightbox').getByLabel('Seek video').focus();
    await rangePage.keyboard.press('9');
    assert.equal(await lastSeek(), 54);
    await rangePage.keyboard.press('0');
    assert.equal(await lastSeek(), 0);
    // Digits typed into a text field are text.
    await rangePage.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'digit-field';
      document.querySelector('.lightbox').append(input);
      input.focus();
    });
    await rangePage.keyboard.press('7');
    assert.equal(await rangePage.locator('#digit-field').inputValue(), '7');
    assert.equal(await lastSeek(), 0);
  } finally {
    await context.close();
  }
}
module.exports = { runMediaViewerScenarios };
