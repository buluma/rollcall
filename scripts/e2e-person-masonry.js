'use strict';
/* global document, window */
const assert = require('node:assert/strict');

// The masonry layout of the person page (RC-211).
const RATIOS = [0.563, 1.333, 0.75, 1.778, 0.563, 1, 0.45];
const ratioOf = (i) => (i === 5 ? 1 : RATIOS[i % RATIOS.length]);
const files = Array.from({ length: 60 }, (_, i) => ({
  url: `/media-files/shape-${i}.${i % 3 ? 'mp4' : 'jpg'}`,
  type: i % 3 ? 'video' : 'image',
  size: 1_000_000 + i,
  createdAt: 1742040000 - i * 86400 * 5,
  // Files 8, 9 and 10 are one post. Every fourth file has no details.
  sourceUrl: `https://www.tiktok.com/@someone/photo/${i > 8 && i < 11 ? 1008 : 1000 + i}`,
  ...(i % 4 && { author: { handle: 'someone' }, description: `Caption ${i} #one #two` }),
  // One file has no picture of its own yet.
  ...(i !== 5 && { ratio: ratioOf(i) }),
}));

async function runPersonMasonryScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await signIn(context);
    const page = await context.newPage();
    let held = null;
    await page.route(/\/api\/media\/persons\/shapes(\?|$)/, (route) =>
      route.fulfill({
        json: {
          id: 'shapes',
          name: 'Many Shapes',
          count: 0,
          files,
          tags: [],
          faces: [],
          total: 60,
        },
      }),
    );
    await page.route('**/api/media/thumb/**', async (route) => {
      await held;
      const i = Number(/-(\d+)\./.exec(route.request().url())[1]);
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(400 * ratioOf(i))}" height="400"><rect width="100%" height="100%" fill="hsl(${i * 47} 45% 45%)"/><circle cx="50%" cy="50%" r="80" fill="#fff8"/></svg>`,
      });
    });
    await page.route('**/media-files/**', (route) => route.abort());
    // Or the server would look the account up on TikTok, and not stop until it has.
    await page.route('**/tiktok/profile-summary/*', (route) =>
      route.fulfill({ status: 404, json: { error: 'not found' } }),
    );

    const grid = page.locator('#person-media-grid');
    const view = page.getByLabel('Profile media layout');
    const card = (i) => page.locator(`.media-card[data-url^="/media-files/shape-${i}."]`);
    const places = () =>
      grid.evaluate((element) =>
        Object.fromEntries(
          [...element.querySelectorAll('.media-card')].map((item) => {
            const box = item.getBoundingClientRect();
            const frame = item.querySelector('.media-thumb').getBoundingClientRect();
            const picture = item
              .querySelector('.media-thumb :is(img, video)')
              .getBoundingClientRect();
            const last = item.lastElementChild.getBoundingClientRect();
            return [
              /-(\d+)\./.exec(item.dataset.url)[1],
              {
                left: box.left,
                right: box.right,
                top: box.top + window.scrollY,
                bottom: box.bottom + window.scrollY,
                ratio: picture.width / picture.height,
                fills:
                  Math.abs(picture.top - frame.top) < 1 &&
                  Math.abs(picture.bottom - frame.bottom) < 1,
                // All of the card is inside its place, without a gap below.
                spare: Math.round(box.bottom - last.bottom),
              },
            ];
          }),
        ),
      );
    const check = (all) => {
      const cards = Object.entries(all);
      for (const [name, { ratio, fills, spare }] of cards) {
        assert.ok(Math.abs(ratio - ratioOf(Number(name))) < 0.02, `${name} has shape ${ratio}`);
        assert.ok(fills, `the picture of ${name} should fill its frame`);
        assert.ok(spare >= 0 && spare < 14, `${name} has ${spare}px below its last line`);
      }
      for (const [name, a] of cards)
        for (const [other, b] of cards)
          assert.ok(
            name === other ||
              a.right <= b.left ||
              b.right <= a.left ||
              a.bottom <= b.top ||
              b.bottom <= a.top,
            `${name} overlaps ${other}`,
          );
    };
    const shot = async (name) =>
      process.env.LAYOUT_SHOTS &&
      page.screenshot({ path: `${process.env.LAYOUT_SHOTS}/${name}.png` });

    await page.goto(`${baseUrl}/person/shapes`);
    await card(0).waitFor();
    assert.equal(await view.inputValue(), 'grid');
    await view.selectOption('masonry');

    // Remembered, and every card has its place before any picture is there.
    let release;
    held = new Promise((resolve) => (release = resolve));
    await page.reload();
    await card(0).waitFor();
    assert.equal(await view.inputValue(), 'masonry');
    await page.waitForTimeout(300);
    const before = await places();
    assert.equal(Object.keys(before).length, 58);
    check(before);
    release();
    await page.waitForFunction(() => {
      const picture = document.querySelector('.media-card[data-url*="-0."] img');
      return picture.complete && picture.naturalWidth;
    });
    await page.waitForTimeout(300);
    assert.deepEqual(await places(), before);
    await shot('person');

    // Details open over the cards below instead of moving them.
    await card(1).locator('summary').click();
    await card(1).getByText('Caption 1').waitFor();
    const opened = await places();
    for (const i of [0, 1, 2, 7, 11, 12]) assert.deepEqual(opened[i].top, before[i].top, `${i}`);
    await shot('person-details');
    await card(1).locator('summary').click();

    // A post opens in place, and the cards after it make room.
    await card(8).getByRole('button', { name: 'Show all 3 files' }).click();
    await card(10).waitFor();
    const unfolded = await places();
    assert.equal(Object.keys(unfolded).length, 60);
    check(unfolded);
    for (const i of [0, 3, 7]) assert.equal(unfolded[i].top, before[i].top);
    await card(8).getByRole('button', { name: 'Collapse 3 files' }).click();
    await card(10).waitFor({ state: 'detached' });

    // Selecting a folded post still selects all its files.
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await card(8).locator('.media-select-checkbox').click();
    await page.getByText('3 selected').waitFor();
    check(await places());
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    // Every card size, with the file sizes shown, and a narrow window.
    await page.getByLabel('Sort profile media').selectOption('size-desc');
    const density = page.getByLabel('Profile grid density');
    const columnsNow = async () =>
      new Set(Object.values(await places()).map(({ left }) => left)).size;
    const columns = [];
    for (const size of ['compact', 'standard', 'comfortable']) {
      await density.selectOption(size);
      await page.waitForTimeout(200);
      check(await places());
      columns.push(await columnsNow());
    }
    assert.ok(columns[0] > columns[1] && columns[1] > columns[2], `${columns}`);
    await density.selectOption('compact');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    check(await places());
    assert.equal(await columnsNow(), 2);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'nothing should stick out sideways',
    );
    await shot('person-phone');

    // Back to the plain grid, where cards are placed by the page again.
    await view.selectOption('grid');
    assert.equal(await card(0).getAttribute('style'), null);
    const [first, second] = [await card(0).boundingBox(), await card(1).boundingBox()];
    assert.equal(first.y, second.y);
  } finally {
    await context.close();
  }
}
module.exports = { runPersonMasonryScenarios };
