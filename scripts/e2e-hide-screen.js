'use strict';
/* global document, window, localStorage, requestAnimationFrame, NodeFilter */

const assert = require('node:assert/strict');
const os = require('node:os');
const { SESSION_TTL_SECONDS, signSession } = require('../lib/auth');

const NEUTRAL_TITLE = 'phoenix: make check';

// A minute of silence, which a <video> plays like any other clip.
function silentClip() {
  const rate = 8000;
  const samples = rate * 60;
  const wav = Buffer.alloc(44 + samples, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples, 40);
  return wav;
}

const cover = (page) => page.locator('dialog.hide-cover');
const back = (page) => cover(page).getByRole('button', { name: 'Return' });
const covered = (page) => back(page).waitFor();
const uncovered = (page) => cover(page).waitFor({ state: 'detached' });

// Nothing but the cover can be seen, focused or read.
async function assertOnlyCover(page) {
  const seen = await page.evaluate(() => {
    const dialog = document.querySelector('dialog.hide-cover');
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    const visible = [];
    while (walker.nextNode())
      if (window.getComputedStyle(walker.currentNode).visibility !== 'hidden')
        visible.push(walker.currentNode.outerHTML.slice(0, 80));
    const { innerWidth: width, innerHeight: height } = window;
    const points = [
      [1, 1],
      [width / 2, height / 2],
      [width - 2, height - 2],
    ];
    return {
      visible,
      onTop: points.every(([x, y]) => dialog.contains(document.elementFromPoint(x, y))),
      focusInside: dialog.contains(document.activeElement),
    };
  });
  assert.deepEqual(seen, { visible: [], onTop: true, focusInside: true });
  assert.equal(await page.title(), NEUTRAL_TITLE);
  assert.doesNotMatch(
    await page.locator('link[rel="icon"]').evaluate((link) => link.href),
    /favicon/,
  );
}

// Notes every frame without the cover in which `selector` was still there.
async function watchForLeak(page, selector) {
  await page.evaluate((content) => {
    window.leaked = false;
    const look = () => {
      if (!document.querySelector('dialog.hide-cover[open]') && document.querySelector(content))
        window.leaked = true;
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, selector);
}

// Waits until the page without the cover was drawn, or the leak is not seen yet.
const leaked = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.leaked))),
      ),
  );

async function runHideScreenScenarios(browser, signIn, baseUrl) {
  const clip = silentClip();
  // A page on its own context, with a video in Maintenance's similar shots.
  async function open(body, options) {
    const context = await browser.newContext(options);
    context.setDefaultTimeout(10_000);
    try {
      await signIn(context);
      const page = await context.newPage();
      await context.route('**/media-files/clip.mp4', (route) =>
        route.fulfill({ body: clip, contentType: 'audio/wav' }),
      );
      await context.route('**/api/media/similar-shots**', (route) =>
        route.fulfill({
          json: {
            state: 'complete',
            offset: 0,
            groupCount: 1,
            groups: [{ files: [{ url: '/media-files/clip.mp4', type: 'video', distance: 0 }] }],
          },
        }),
      );
      await body(page, context);
    } finally {
      await context.close();
    }
  }
  const openLibrary = async (page) => {
    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
  };
  const openVideo = async (page) => {
    await page.goto(`${baseUrl}/maintenance`);
    await page
      .locator('summary')
      .filter({ hasText: /^Similar shots$/ })
      .click();
    await page.locator('.similar-shot-group button').first().click();
    await page.waitForFunction(() => document.querySelector('.lightbox video')?.currentTime > 0);
  };

  // The key covers an open viewer, even in fullscreen, and pauses its video.
  await open(async (page) => {
    await openVideo(page);
    const title = await page.title();
    const icon = await page.locator('link[rel="icon"]').evaluate((link) => link.href);
    const video = page.locator('.lightbox video');
    const state = () =>
      video.evaluate((element) => ({
        paused: element.paused,
        muted: element.muted,
        at: element.currentTime,
      }));
    await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await page.waitForFunction(() => document.fullscreenElement);
    const { muted } = await state();
    for (const key of ['Control+Backquote', 'Alt+Backquote', 'Meta+Backquote'])
      await page.keyboard.press(key);
    assert.equal(await cover(page).count(), 0, 'modifiers leave the key alone');

    await page.keyboard.press('Backquote');
    await covered(page);
    await assertOnlyCover(page);
    const text = await cover(page).innerText();
    for (const real of [
      'rollcall',
      '127.0.0.1',
      'localhost',
      os.hostname(),
      os.userInfo().username,
    ])
      assert.equal(text.toLowerCase().includes(real.toLowerCase()), false, `cover names ${real}`);
    const hidden = await state();
    assert.equal(hidden.paused, true);
    // Nothing starts it: not the page, nor a system control.
    await video.evaluate((element) => void element.play());
    assert.equal((await state()).paused, true);

    // None of these may reach the page or lift the cover.
    for (const key of ['Escape', 'Escape', 'Backquote', 'n', 'd', 'k', '5', '?', 'ArrowRight'])
      await page.keyboard.press(key);
    await page.mouse.click(5, 5);
    await assertOnlyCover(page);

    // A dialog that opens by itself does not get above it.
    await page.evaluate(() => {
      const late = Object.assign(document.createElement('dialog'), { id: 'late' });
      late.textContent = 'Late dialog';
      document.body.append(late);
      late.showModal();
    });
    await page.waitForFunction(() =>
      document.querySelector('.hide-cover').contains(document.activeElement),
    );
    await assertOnlyCover(page);
    await page.evaluate(() => document.getElementById('late').remove());
    // Nor does a title the page sets meanwhile show in the tab.
    await page.evaluate((next) => (document.title = next), title);
    assert.equal(await page.title(), NEUTRAL_TITLE);

    await page.keyboard.press('Enter');
    await uncovered(page);
    assert.equal(await page.title(), title);
    assert.equal(await page.locator('link[rel="icon"]').evaluate((link) => link.href), icon);
    assert.deepEqual(await state(), { paused: true, muted, at: hidden.at });
    assert.equal(
      await page.evaluate(() => document.activeElement.getAttribute('aria-label')),
      'Exit fullscreen',
    );
    await page.keyboard.press('k');
    await page.waitForFunction(() => !document.querySelector('.lightbox video').paused);

    // The viewer covers the top bar, so it has a button of its own.
    await page.locator('.lightbox').getByRole('button', { name: 'Hide page' }).click();
    await covered(page);
    assert.equal((await state()).paused, true);
  });

  // In a text field the key types. The button hides, and the page comes back as it was.
  await open(
    async (page) => {
      await openLibrary(page);
      await page.evaluate(() => (document.querySelector('main').style.minHeight = '4000px'));
      const search = page.locator('#photo-search');
      await search.press('Backquote');
      assert.equal(await search.inputValue(), '`');
      assert.equal(await cover(page).count(), 0);
      await search.fill('');
      const hide = page.getByRole('button', { name: 'Hide page' });
      await hide.focus();
      await page.waitForFunction(() => {
        window.scrollTo(0, 700);
        return window.scrollY === 700;
      });
      await hide.click();
      await covered(page);
      await assertOnlyCover(page);
      await page.mouse.wheel(0, 400);
      for (const key of ['PageDown', 'End', 'Home']) await page.keyboard.press(key);
      await page.keyboard.press('Space');
      await uncovered(page);
      assert.equal(await page.evaluate(() => window.scrollY), 700);
      assert.equal(await hide.evaluate((button) => button === document.activeElement), true);

      // The person page has a header of its own.
      await page.goto(`${baseUrl}/person/p1`);
      await page.locator('#person-title').waitFor();
      await page.getByRole('button', { name: 'Hide page' }).click();
      await covered(page);
      await back(page).click();
      await uncovered(page);
    },
    { viewport: { width: 390, height: 844 } },
  );

  // All tabs hide and return together, and a reload stays hidden from its first frame.
  await open(async (page, context) => {
    await openLibrary(page);
    const other = await context.newPage();
    await other.goto(`${baseUrl}/albums`);
    await other.getByRole('heading', { name: 'Albums', level: 1 }).waitFor();
    await page.bringToFront();
    await page.locator('body').press('Backquote');
    await covered(page);
    await covered(other);
    await assertOnlyCover(other);

    // Without the app's own code there is nothing but the first frame.
    await page.route('**/_app/**', (route) => route.abort());
    await page.reload();
    await covered(page);
    await assertOnlyCover(page);
    await page.unroute('**/_app/**');
    await page.reload();
    await page.locator('.media-card').first().waitFor({ state: 'attached' });
    await assertOnlyCover(page);

    await back(page).click();
    await uncovered(page);
    await uncovered(other);
    assert.match(await page.title(), /Rollcall/);
    assert.equal(await page.evaluate(() => localStorage.getItem('rollcall-hidden')), null);
    await page.reload();
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
    assert.equal(await cover(page).count(), 0);
  });

  // The Slideshow waits for the user, also when it was loaded under the cover.
  await open(async (page) => {
    await page.goto(`${baseUrl}/overview`);
    await page.getByRole('button', { name: 'Pause slideshow' }).waitFor();
    await page.locator('body').press('Backquote');
    await covered(page);
    await back(page).click();
    await uncovered(page);
    await page.getByRole('button', { name: 'Play slideshow' }).click();
    await page.getByRole('button', { name: 'Pause slideshow' }).waitFor();
    await page.locator('body').press('Backquote');
    await page.reload();
    await covered(page);
    await page.locator('#overview-image').waitFor({ state: 'attached' });
    await back(page).click();
    await uncovered(page);
    await page.getByRole('button', { name: 'Play slideshow' }).waitFor();
  });

  // A session that ran out meanwhile leads to the sign-in, and no answer to no content either.
  await open(async (page, context) => {
    await openLibrary(page);
    await page.locator('body').press('Backquote');
    await covered(page);
    await watchForLeak(page, '.media-card, .sidebar');
    const session = (await context.cookies()).find(({ name }) => name === 'rollcall_session');
    const expired = Math.floor(Date.now() / 1000) - SESSION_TTL_SECONDS - 1;
    await context.addCookies([
      {
        ...session,
        value: encodeURIComponent(signSession('sidebar-smoke-session-secret', expired)),
      },
    ]);
    await back(page).click();
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
    assert.equal(await page.title(), 'Sign in · Rollcall');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'shell-password');
    assert.equal(await leaked(page), false);

    await signIn(context);
    await openLibrary(page);
    await page.locator('body').press('Backquote');
    await covered(page);
    await watchForLeak(page, '.media-card, .sidebar');
    await page.route('**/api/auth/status', (route) => route.abort());
    await back(page).click();
    await page.getByRole('heading', { name: 'Unable to connect' }).waitFor();
    assert.equal(await leaked(page), false);
  });

  // So does a Vault that locked. One that was locked all along changes nothing.
  await open(async (page) => {
    let unlocked = true;
    let lists = 0;
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked } }),
    );
    await page.route('**/api/media/media-list?*', (route) => {
      lists++;
      const files = unlocked
        ? [{ url: '/media-files/first.jpg', type: 'image', vaultId: 'v1' }]
        : [];
      return route.fulfill({
        json: { files, total: files.length, typeCounts: {}, vaultCounts: {} },
      });
    });
    // People does not react to a lock by itself.
    await page.route('**/api/media/persons?*', (route) => {
      lists++;
      const persons = unlocked
        ? [{ id: 'p1', name: 'Vault Person', count: 2, faceCount: 2, vaultShare: 'all' }]
        : [];
      return route.fulfill({ json: { persons, total: persons.length } });
    });
    const noted = () =>
      page.waitForResponse((response) => response.url().endsWith('/api/vault/status'));
    for (const [path, content] of [
      ['/vault', '.media-card:not(.skeleton-card)'],
      ['/', '.person-card'],
    ]) {
      unlocked = true;
      await page.goto(baseUrl + path);
      await page.locator(content).first().waitFor();
      let status = noted();
      await page.locator('body').press('Backquote');
      await covered(page);
      await status;
      await watchForLeak(page, content);
      unlocked = false;
      await back(page).click();
      await uncovered(page);
      if (path === '/vault') await page.getByRole('heading', { name: 'Vault locked' }).waitFor();
      assert.equal(await leaked(page), false, path);

      status = noted();
      const before = lists;
      await page.locator('body').press('Backquote');
      await covered(page);
      await status;
      await back(page).click();
      await uncovered(page);
      assert.equal(lists, before, `${path} must not reload for a Vault that was locked before`);
    }
  });
}

module.exports = { runHideScreenScenarios };
