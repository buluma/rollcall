'use strict';
/* global document, window */
const assert = require('node:assert/strict');

// The masonry and contact sheet layouts of the gallery (RC-193).
const MARCH = 1742040000;
const JANUARY = 1736942400;
const RATIOS = [0.563, 1.333, 0.75, 1.778, 0.563, 1, 0.45];
const dayKey = ({ createdAt }) => {
  const date = new Date(createdAt * 1000);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
};
const filesOf = (name, createdAt, count) =>
  Array.from({ length: count }, (_, i) => ({
    url: `/media-files/${name}-${i}.${i % 3 ? 'mp4' : 'jpg'}`,
    type: i % 3 ? 'video' : 'image',
    duration: i % 3 ? 15 + i : undefined,
    createdAt,
    author: {
      handle: i % 9 ? `author${i % 9}` : 'someone.with.a.name.that.is.longer.than.the.card',
    },
    description: 'A caption #one #two',
    // One file has no picture of its own yet.
    ...(i === 4 && { textMatch: { t: 3, snippet: 'seen on the screen' } }),
    ...(i !== 5 && { ratio: RATIOS[i % RATIOS.length] }),
  }));

async function runLibraryLayoutScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await signIn(context);
    const page = await context.newPage();
    const files = [...filesOf('a', MARCH, 300), ...filesOf('b', JANUARY, 90)];
    const limits = [];
    let held = null;
    await page.route('**/api/media/media-list?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (!params.has('gallery')) return route.continue();
      const [offset, limit] = ['offset', 'limit'].map((name) => Number(params.get(name)));
      if (!params.has('day')) limits.push(limit);
      const matching = files.filter(
        (file) => !params.has('day') || dayKey(file) === params.get('day'),
      );
      return route.fulfill({
        json: {
          files: matching.slice(offset, offset + limit),
          total: matching.length,
          typeCounts: { image: 130, video: 260 },
          ...(params.has('timeZone') && {
            months: [
              { createdAt: MARCH, offset: 0 },
              { createdAt: JANUARY, offset: 300 },
            ],
            dayCounts: {
              [dayKey({ createdAt: MARCH })]: 300,
              [dayKey({ createdAt: JANUARY })]: 90,
            },
          }),
        },
      });
    });
    await page.route('**/api/media/thumb/**', async (route) => {
      await held;
      const i = Number(/-(\d+)\./.exec(route.request().url())[1]);
      const width = Math.round(400 * (i === 5 ? 1 : RATIOS[i % RATIOS.length]));
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="400"><rect width="100%" height="100%" fill="hsl(${i * 47} 45% 45%)"/><circle cx="50%" cy="50%" r="80" fill="#fff8"/></svg>`,
      });
    });
    await page.route('**/media-files/**', (route) => route.abort());

    const grid = page.locator('#media-grid');
    const layout = (name) =>
      page.getByRole('group', { name: 'Layout' }).getByRole('button', { name, exact: false });
    const thumb = (name) =>
      page.locator(`.media-card[data-url^="/media-files/${name}."] .media-thumb`);
    const selected = (n) =>
      page.locator('#media-bulk-count').getByText(`${n} selected`, { exact: true }).waitFor();
    // Where every card is on the page, by its file.
    const places = () =>
      grid.evaluate((element) =>
        Object.fromEntries(
          [...element.querySelectorAll('.media-card')].map((card) => {
            const box = card.getBoundingClientRect();
            const frame = card.querySelector('.media-thumb').getBoundingClientRect();
            const picture = card
              .querySelector('.media-thumb :is(img, video)')
              .getBoundingClientRect();
            const match = card.querySelector('.media-text-match');
            return [
              /\/([ab]-\d+)\./.exec(card.dataset.url)[1],
              {
                left: box.left,
                right: box.right,
                top: box.top + window.scrollY,
                bottom: box.bottom + window.scrollY,
                ratio: picture.width / picture.height,
                fills:
                  Math.abs(picture.top - frame.top) < 1 &&
                  Math.abs(picture.bottom - frame.bottom) < 1 &&
                  picture.right <= box.right + 0.5,
                // What is below the picture has to fit in the height set aside for it.
                fits: !match || match.getBoundingClientRect().bottom <= box.bottom + 0.5,
              },
            ];
          }),
        ),
      );
    const shot = async (name) =>
      process.env.LAYOUT_SHOTS &&
      page.screenshot({ path: `${process.env.LAYOUT_SHOTS}/${name}.png` });

    await page.goto(`${baseUrl}/library?sort=date-desc`);
    await thumb('a-0').waitFor();
    assert.equal(await layout('Portrait').getAttribute('aria-pressed'), 'true');
    await shot('portrait');

    // Masonry is remembered, and its cards have their place and shape before any
    // picture is there.
    await layout('Masonry').click();
    let release;
    held = new Promise((resolve) => (release = resolve));
    await page.reload();
    await thumb('a-0').waitFor();
    assert.equal(await layout('Masonry').getAttribute('aria-pressed'), 'true');
    await page.waitForTimeout(300);
    const before = await places();
    const cards = Object.entries(before);
    assert.ok(cards.length > 15, `${cards.length} cards`);
    for (const [name, { ratio, fills, fits }] of cards) {
      assert.ok(fills && fits, `${name}: fills ${fills}, fits ${fits}`);
      const i = Number(name.slice(2));
      const wanted = i === 5 ? 1 : RATIOS[i % RATIOS.length];
      assert.ok(Math.abs(ratio - wanted) < 0.02, `${name} has shape ${ratio}, not ${wanted}`);
    }
    for (const [name, card] of cards)
      for (const [other, box] of cards)
        assert.ok(
          name === other ||
            card.right <= box.left ||
            box.right <= card.left ||
            card.bottom <= box.top ||
            box.bottom <= card.top,
          `${name} overlaps ${other}`,
        );
    release();
    await page.waitForFunction(() => {
      const picture = document.querySelector('.media-card[data-url*="/a-0."] img');
      return picture.complete && picture.naturalWidth;
    });
    await page.waitForTimeout(300);
    const after = await places();
    for (const [name, card] of cards) if (after[name]) assert.deepEqual(after[name], card, name);
    await shot('masonry');

    // Details open over the other cards instead of moving them.
    await grid.locator('.media-card summary').first().click();
    await grid.getByText('A caption').first().waitFor();
    const opened = await places();
    for (const name of ['a-1', 'a-7', 'a-9']) assert.deepEqual(opened[name], after[name], name);
    await shot('masonry-details');
    await grid.locator('.media-card summary').first().click();

    // Only the cards near the screen exist, also far down a long day.
    for (const until = Date.now() + 30_000; await page.locator('#media-load-more').count();) {
      assert.ok(Date.now() < until, 'scrolling down should load every file');
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await thumb('b-89').waitFor();
    assert.equal(await thumb('a-0').count(), 0);
    assert.ok((await grid.locator('.media-card').count()) < 150);

    // A month jump ends at the first day of that month.
    const rail = page.getByRole('navigation', { name: 'Library months' });
    await rail.getByRole('button', { name: 'March 2025' }).click();
    await thumb('a-0').waitFor();
    await rail.getByRole('button', { name: 'January 2025' }).click();
    const january = grid.locator('.media-date-header').filter({ hasText: 'Jan 15, 2025' });
    await january.waitFor();
    await rail.locator('[aria-label="January 2025"][aria-current=date]').waitFor();
    const top = (await january.boundingBox()).y;
    assert.ok(top > 100 && top < 180, `January starts at ${top}`);
    await thumb('b-0').waitFor();

    // Selecting follows the order of the files: with Shift, by day, by dragging
    // and with the keyboard.
    const select = page.locator('#media-select-toggle');
    await page.evaluate(() => window.scrollTo(0, 0));
    await select.click();
    await thumb('a-1').click();
    await thumb('a-6').click({ modifiers: ['Shift'] });
    await selected(6);
    await thumb('a-7').focus();
    await page.keyboard.press('Space');
    await selected(7);
    await shot('masonry-select');
    await grid.locator('.media-date-header input').first().click();
    await selected(300);
    await select.click();
    await select.click();
    const middle = async (name) => {
      const box = await thumb(name).boundingBox();
      return [box.x + box.width / 2, box.y + box.height / 2];
    };
    await page.mouse.move(...(await middle('a-0')));
    await page.mouse.down();
    await page.mouse.move(...(await middle('a-3')), { steps: 5 });
    await page.mouse.up();
    await selected(4);
    await select.click();

    // With a size on the cards, and ungrouped.
    await page.locator('#media-sort').selectOption('size-desc');
    await page.waitForURL((url) => url.searchParams.get('sort') === 'size-desc');
    await thumb('a-0').waitFor();
    assert.equal(await grid.locator('.media-date-header').count(), 0);
    await shot('masonry-size');
    await page.locator('#media-sort').selectOption('date-desc');
    await grid.locator('.media-date-header').first().waitFor();
    await page.getByRole('button', { name: 'Compact grid' }).click();
    await page.waitForTimeout(300);
    for (const [name, { ratio, fills }] of Object.entries(await places())) {
      const i = Number(name.slice(2));
      assert.ok(fills, `${name} should fill its card, not more`);
      assert.ok(
        Math.abs(ratio - (i === 5 ? 1 : RATIOS[i % RATIOS.length])) < 0.03,
        `${name}: ${ratio}`,
      );
    }
    await shot('masonry-compact');
    await page.getByRole('button', { name: 'Standard grid' }).click();

    // A contact sheet: many small squares, no players and no text below.
    const inView = () =>
      grid
        .locator('.media-card')
        .evaluateAll((all) => all.filter((card) => card.getBoundingClientRect().top < 900).length);
    const inMasonry = await inView();
    limits.length = 0;
    await layout('Contact').click();
    await page.reload();
    await thumb('a-0').waitFor();
    assert.equal(limits.at(-1), 200);
    const tile = await thumb('a-0').boundingBox();
    assert.ok(tile.width < 120 && Math.abs(tile.width - tile.height) < 1, JSON.stringify(tile));
    assert.ok((await inView()) > 3 * inMasonry, `${await inView()} against ${inMasonry}`);
    assert.equal(await grid.locator('video, .byline, .faces').count(), 0);
    await shot('contact');
    await rail.getByRole('button', { name: 'January 2025' }).click();
    await thumb('b-0').waitFor();
    await rail.locator('[aria-label="January 2025"][aria-current=date]').waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await select.click();
    await grid.locator('.media-select-checkbox').nth(2).click();
    await selected(1);
    await shot('contact-select');
    await select.click();
    await thumb('a-0').or(thumb('b-0')).first().click();
    await page.locator('.lightbox:not([hidden])').waitFor();
    await page.keyboard.press('Escape');

    // Favorites shares the layout; Search keeps its own look.
    await page.unroute('**/api/media/thumb/**');
    await page.goto(`${baseUrl}/favorites`);
    await grid.locator('.media-card').first().waitFor();
    assert.equal(await layout('Contact').getAttribute('aria-pressed'), 'true');
    await page.goto(`${baseUrl}/search`);
    await grid.locator('.media-card .media-card-meta').first().waitFor();
    assert.equal(await page.getByRole('group', { name: 'Layout' }).count(), 0);
  } finally {
    await context.close();
  }
}
module.exports = { runLibraryLayoutScenarios };
