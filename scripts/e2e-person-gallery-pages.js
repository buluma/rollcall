'use strict';
/* global document */
const assert = require('assert');

const TOTAL = 450;
const PAGE = 200;

// The person page renders its first 200 files as soon as they arrive and loads
// the rest in the background (RC-63). Later pages are held here so the test can
// see the page before they land, then check that type filters and viewer
// navigation cross page boundaries, and that leaving for another person stops
// the old person's remaining requests.
async function runPersonGalleryPageScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    // Fixture files do not exist on disk; serve a tiny image for every thumbnail
    // and media request so the grid and viewer render without 404s.
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
    await page.route(/\/(api\/media\/thumb|media-files)\/gallery-/, (route) =>
      route.fulfill({ contentType: 'image/svg+xml', body: svg }),
    );
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: [] } }),
    );

    const files = (id) =>
      Array.from({ length: TOTAL }, (_, index) => ({
        url: `/media-files/gallery-${id}-${String(index).padStart(3, '0')}.jpg`,
        type: index % 3 === 0 ? 'video' : 'image',
        createdAt: 1735689600 - index * 60,
      }));
    const people = { g1: files('g1'), g2: files('g2').slice(0, 3) };
    const requests = [];
    /** @type {Array<() => void>} */
    let held = [];
    let holdLaterPages = true;
    const release = () => {
      holdLaterPages = false;
      for (const resume of held.splice(0)) resume();
    };
    await page.route(/\/api\/media\/persons\/g\d(\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      const id = url.pathname.split('/').pop();
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || PAGE);
      requests.push({ id, offset });
      if (offset > 0 && holdLaterPages) await new Promise((resume) => held.push(resume));
      const all = people[id];
      const body = {
        id,
        name: id === 'g1' ? 'Gallery One' : 'Gallery Two',
        count: 1,
        files: all.slice(offset, offset + limit),
        tags: [],
        total: all.length,
        offset,
        limit,
      };
      if (offset === 0) body.faces = [{ id: `${id}-face`, cropUrl: '/favicon.svg' }];
      try {
        await route.fulfill({ json: body });
      } catch {
        // An aborted load closes its request before the held page is released.
      }
    });

    // Polls test-side state (held requests, request log) the page cannot see.
    const until = async (condition) => {
      for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
        await page.waitForTimeout(50);
      }
    };
    const cards = page.locator('#person-media-grid .media-card');
    const count = page.locator('#person-gallery-count');

    await page.goto(`${baseUrl}/person/g1`);
    // The first page renders while page two is still held.
    await page.getByRole('heading', { name: 'Gallery One' }).waitFor();
    await page.waitForFunction(
      (expected) => document.querySelectorAll('#person-media-grid .media-card').length === expected,
      PAGE,
    );
    assert.match(await count.textContent(), /Loading more media/);
    assert.deepEqual(
      requests.map((item) => item.offset),
      [0, PAGE],
    );
    // Select all waits for every page instead of silently covering 200 of 450.
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    const selectAll = page.locator('#person-select-all');
    assert.equal(await selectAll.isDisabled(), true);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    release();
    await page.waitForFunction(
      (expected) => document.querySelectorAll('#person-media-grid .media-card').length === expected,
      TOTAL,
    );
    assert.doesNotMatch(await count.textContent(), /Loading more media/);
    assert.match(await count.textContent(), new RegExp(`^${TOTAL} media`));
    assert.deepEqual(
      requests.map((item) => item.offset),
      [0, PAGE, PAGE * 2],
    );
    // Faces come from the first page only and survive the later appends.
    const reviewFaces = page.getByRole('button', { name: 'Review faces (1)' });
    assert.equal(await reviewFaces.count(), 1);
    assert.equal(await reviewFaces.getAttribute('aria-expanded'), 'false');
    await reviewFaces.press('Enter');
    await page.waitForFunction(() => document.activeElement?.matches('.face-review-card'));
    assert.equal(
      await page.locator('#person-media-grid ~ #person-face-review .face-review-card').count(),
      1,
      'the correction tools follow the gallery',
    );
    await reviewFaces.press('Enter');
    assert.equal(await reviewFaces.getAttribute('aria-expanded'), 'false');

    // Select all now covers every page.
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await selectAll.click();
    await page.getByText(`${TOTAL} selected`).waitFor();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    // The type filter covers files from every page.
    const videos = people.g1.filter((file) => file.type === 'video');
    await page.getByLabel('Filter profile media by type').selectOption('video');
    await page.waitForFunction(
      (expected) => document.querySelectorAll('#person-media-grid .media-card').length === expected,
      videos.length,
    );
    assert.equal(
      await cards.last().getAttribute('data-url'),
      videos[videos.length - 1].url,
      'the last video comes from the third page',
    );
    await page.getByLabel('Filter profile media by type').selectOption('');

    // Viewer navigation steps from the last file of page one into page two.
    await page.locator(`.media-card[data-url="${people.g1[PAGE - 1].url}"] .media-thumb`).click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    await viewer.waitFor();
    await page.locator('.lightbox-counter', { hasText: `${PAGE} / ${TOTAL}` }).waitFor();
    await page.keyboard.press('ArrowRight');
    await page.locator('.lightbox-counter', { hasText: `${PAGE + 1} / ${TOTAL}` }).waitFor();
    await page.keyboard.press('Escape');

    // Refreshing the person already shown (here a sort change) keeps the full
    // grid until every page is in instead of shrinking it to one page.
    holdLaterPages = true;
    requests.length = 0;
    await page.getByLabel('Sort profile media').selectOption('name');
    await until(() => held.length > 0);
    assert.equal(held.length, 1, 'the refresh should be waiting on page two');
    assert.equal(await cards.count(), TOTAL);
    release();
    await until(() => requests.length >= 3);
    assert.deepEqual(
      requests.map((item) => item.offset),
      [0, PAGE, PAGE * 2],
    );
    assert.equal(await cards.count(), TOTAL);
    // The fixture ignores sort, so wait for this refresh's requests, not the order.
    requests.length = 0;
    await page.getByLabel('Sort profile media').selectOption('date-desc');
    await until(() => requests.length >= 3);
    assert.deepEqual(
      requests.map((item) => item.offset),
      [0, PAGE, PAGE * 2],
    );

    // Switching people mid-load stops the old person's remaining pages.
    holdLaterPages = true;
    requests.length = 0;
    await page.reload();
    await page.getByRole('heading', { name: 'Gallery One' }).waitFor();
    await page.waitForFunction(
      (expected) => document.querySelectorAll('#person-media-grid .media-card').length === expected,
      PAGE,
    );
    // Switch only once page two is in flight, so the old load is mid-request.
    await until(() => held.length > 0);
    assert.deepEqual(
      requests.map((item) => item.offset),
      [0, PAGE],
      'the first person should be waiting on page two',
    );
    await page.evaluate(() => {
      // Client-side navigation, as the previous/next person links do.
      const link = document.createElement('a');
      link.href = '/person/g2';
      document.body.appendChild(link);
      link.click();
    });
    await page.getByRole('heading', { name: 'Gallery Two' }).waitFor();
    await page.waitForFunction(
      () => document.querySelectorAll('#person-media-grid .media-card').length === 3,
    );
    release();
    // Give a stale load time to request its next page or overwrite the grid.
    await page.waitForTimeout(300);
    assert.deepEqual(
      requests.filter((item) => item.id === 'g1').map((item) => item.offset),
      [0, PAGE],
      'the superseded load must not request page three',
    );
    await page.getByRole('heading', { name: 'Gallery Two' }).waitFor();
    assert.equal(await cards.count(), 3);
    assert.match(await count.textContent(), /^3 media/);
    assert.equal(
      await cards.first().getAttribute('data-url'),
      people.g2[0].url,
      'the stale page must not leak into the new person',
    );
  } finally {
    await context.close();
  }
}

module.exports = { runPersonGalleryPageScenarios };
