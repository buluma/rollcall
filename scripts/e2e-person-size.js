'use strict';
const assert = require('assert');

const MB = 1024 * 1024;

// RC-173: a person's files sort and filter by size, where a post counts with
// all of its files, and the choice is remembered.
async function runPersonSizeScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
    await page.route(/\/(api\/media\/thumb|media-files)\/size-/, (route) =>
      route.fulfill({ contentType: 'image/svg+xml', body: svg }),
    );
    const file = (name, size, more = {}) => ({
      url: `/media-files/size-${name}.jpg`,
      type: 'image',
      createdAt: 1735689600,
      ...(size !== null && { size }),
      ...more,
    });
    const post = { sourceUrl: 'https://www.tiktok.com/@ann/photo/123' };
    const files = [
      file('small', 0.5 * MB),
      file('set1', 40 * MB, post),
      file('lost', null),
      file('clip', 60 * MB, { type: 'video' }),
      file('set2', 30 * MB, post),
      file('mid', 12 * MB),
    ];
    const sorts = [];
    await page.route(/\/api\/media\/persons\/p1(\?|$)/, (route) => {
      sorts.push(new URL(route.request().url()).searchParams.get('sort'));
      return route.fulfill({
        json: { id: 'p1', name: 'Ann', count: 1, faces: [], files, total: files.length, tags: [] },
      });
    });
    const shown = async () =>
      (
        await page
          .locator('#person-media-grid .media-card')
          .evaluateAll((cards) => cards.map((card) => card.dataset.url))
      ).map((url) => url.replace('/media-files/size-', '').replace('.jpg', ''));
    const count = page.locator('#person-gallery-count');
    const sort = page.getByRole('combobox', { name: 'Sort profile media' });
    const size = page.getByRole('combobox', { name: 'Filter profile media by size' });
    const type = page.getByRole('combobox', { name: 'Filter profile media by type' });

    await page.goto(`${baseUrl}/person/p1`);
    await count.getByText('6 media · 5 posts').waitFor();
    assert.deepEqual(await shown(), ['small', 'set1', 'lost', 'clip', 'mid']);
    assert.equal(await page.getByText('60.0 MB').count(), 0);

    // The two pictures of one post are 70 MB together, more than the clip.
    await sort.selectOption('Largest first');
    await page.getByText('Video · ', { exact: false }).getByText('60.0 MB').waitFor();
    assert.deepEqual(await shown(), ['set1', 'clip', 'mid', 'small', 'lost']);
    // Sizes are sorted in the page, so nothing was asked of the server again.
    assert.deepEqual([...new Set(sorts)], ['date-desc']);
    const loads = sorts.length;
    await sort.selectOption('Smallest first');
    assert.deepEqual(await shown(), ['small', 'mid', 'clip', 'set1', 'lost']);
    assert.equal(sorts.length, loads);
    await page.getByRole('checkbox', { name: 'Group by post' }).uncheck();
    assert.deepEqual(await shown(), ['small', 'mid', 'set2', 'set1', 'clip', 'lost']);

    // The viewer goes through the files in the order the page shows.
    await page.getByRole('button', { name: 'Open image size-mid.jpg' }).click();
    await page.locator('.lightbox img[src*="size-mid"]').first().waitFor();
    await page.keyboard.press('ArrowRight');
    await page.locator('.lightbox img[src*="size-set2"]').first().waitFor();
    await page.keyboard.press('Escape');

    // Together with the type filter, and remembered after a reload.
    await size.selectOption('Above 10 MB');
    await count.getByText('4 media · 4 posts').waitFor();
    assert.deepEqual(await shown(), ['mid', 'set2', 'set1', 'clip']);
    await type.selectOption('Photos');
    await count.getByText('3 media · 3 posts').waitFor();
    await page.reload();
    await count.getByText('3 media · 3 posts').waitFor();
    assert.deepEqual(await shown(), ['mid', 'set2', 'set1']);
    assert.equal(await size.inputValue(), 'Above 10 MB');

    // Selected files that a filter hides are not selected any more.
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.locator('#person-select-all').click();
    await page.getByText('3 selected').waitFor();
    await size.selectOption('Below 10 MB');
    await count.getByText('1 media · 1 post').waitFor();
    assert.equal(await page.getByText('3 selected').count(), 0);

    await size.selectOption('Above 100 MB');
    await page.getByText('No media matches the selected filters.').waitFor();
    await size.selectOption('Any size');
    await type.selectOption('Photos and videos');
    await count.getByText('6 media · 6 posts').waitFor();
  } finally {
    await context.close();
  }
}
module.exports = { runPersonSizeScenarios };
