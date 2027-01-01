'use strict';
/* global document, window */
const assert = require('assert');

const DAY = 86400;
const JANUARY = 1736942400;
const pad = (n) => String(n).padStart(3, '0');

// Recently added and back-to-top in the gallery (RC-198).
async function runRecentlyAddedScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    timezoneId: 'Africa/Nairobi',
  });
  try {
    await signIn(context);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    // Posted one a day, but arrived in another order: any two neighbours by
    // post date came in on different days.
    const files = Array.from({ length: 180 }, (_, i) => ({
      url: `/media-files/first.jpg?i=${pad(i)}`,
      type: 'image',
      createdAt: JANUARY - Math.floor(i / 2) * DAY,
      provenance: { arrivedAt: JANUARY + (400 - (i % 3)) * DAY, arrivalBasis: 'imported' },
    }));
    let hold = () => null;
    const queries = [];
    await page.route('**/api/media/media-list?*', async (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (!params.has('gallery')) return route.continue();
      queries.push(params);
      await hold(params);
      const sort = params.get('sort') || 'date-desc';
      const dateOf = (file) => (sort === 'added' ? file.provenance.arrivedAt : file.createdAt);
      let shown = files.slice();
      if (sort === 'added') shown.sort((a, b) => b.provenance.arrivedAt - a.provenance.arrivedAt);
      // Far from any order by date.
      if (sort === 'name') shown.sort((a, b) => a.url.slice(-1).localeCompare(b.url.slice(-1)));
      const keyOf = (file) => {
        const date = new Date((dateOf(file) + 3 * 3600) * 1000);
        return `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}-${date.getUTCDate()}`;
      };
      if (params.get('day')) shown = shown.filter((file) => keyOf(file) === params.get('day'));
      const dayCounts = {};
      const months = [];
      shown.forEach((file, offset) => {
        const key = keyOf(file);
        dayCounts[key] = (dayCounts[key] || 0) + 1;
        const month = key.slice(0, key.lastIndexOf('-'));
        if (!months.some((item) => item.month === month))
          months.push({ month, createdAt: dateOf(file), offset });
      });
      const offset = Number(params.get('offset'));
      return route.fulfill({
        json: {
          files: shown.slice(offset, offset + Number(params.get('limit'))),
          total: shown.length,
          ...(params.has('timeZone') && { months, dayCounts }),
        },
      });
    });

    const grid = page.locator('#media-grid');
    const first = async (i) => {
      await page.waitForFunction(
        (url) => document.querySelector('#media-grid .media-card')?.dataset.url === url,
        `/media-files/first.jpg?i=${pad(i)}`,
      );
      await page.locator('#media-grid[aria-busy=false]').waitFor();
    };
    const header = page.locator('.media-date-header').first();
    const button = page.getByRole('button', { name: 'Recently added', exact: true });
    const sort = page.locator('#media-sort');

    await page.goto(`${baseUrl}/library?sort=date-desc`);
    await first(0);

    // While the new order loads, the old list must not be grouped by it: one
    // day would get several headers, which stops the grid.
    let release;
    const wait = async (change) => {
      const held = new Promise((resolve) => (release = resolve));
      hold = () => held;
      await change();
      await page.locator('#media-grid[aria-busy=true]').waitFor();
      await page.evaluate(() => window.scrollBy(0, 300));
      await page.waitForTimeout(100);
      assert.deepEqual(errors, []);
      hold = () => null;
      release();
    };
    await wait(() => button.click());
    await first(0);
    await header.getByText('Added Thursday, Feb 19, 2026').waitFor();
    await header.getByText('60 items', { exact: true }).waitFor();
    assert.equal(await button.getAttribute('aria-pressed'), 'true');
    assert.equal(await sort.inputValue(), 'added');
    await page.waitForURL((url) => url.searchParams.get('sort') === 'added');
    await wait(() => sort.selectOption('name'));
    await page.waitForFunction(() => !document.querySelector('.media-date-header'));
    await wait(() => sort.selectOption('date-desc'));
    await header.getByText('Wednesday, Jan 15, 2025').waitFor();
    assert.equal((await header.textContent()).includes('Added'), false);

    // A whole day is the day it arrived.
    await page.evaluate(() => window.scrollTo(0, 0));
    await button.click();
    await header.getByText('Added', { exact: false }).waitFor();
    await page.locator('#media-select-toggle').click();
    await page.locator('.media-date-header input').first().click();
    await page.locator('#media-bulk-count').getByText('60 selected', { exact: true }).waitFor();
    await page.locator('#media-select-toggle').click();
    // Pressing it again goes back to the usual order.
    await button.click();
    await header.getByText('Wednesday, Jan 15, 2025').waitFor();
    assert.equal(await sort.inputValue(), 'date-desc');

    // Back to top shows up after scrolling, without covering the months.
    const top = page.getByRole('button', { name: 'Back to top' });
    await page.evaluate(() => window.scrollTo(0, 0));
    await top.waitFor({ state: 'hidden' });
    await page.evaluate(() => window.scrollTo(0, 2500));
    await top.waitFor();
    const rail = await page.locator('.month-rail').evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.top + Math.max(box.height, parseFloat(window.getComputedStyle(element).maxHeight));
    });
    assert.ok(rail <= (await top.boundingBox()).y, 'the months end above the button');
    await top.click();
    await page.waitForFunction(() => window.scrollY === 0);
    await top.waitFor({ state: 'hidden' });

    // After a month jump it brings the newest file back.
    const months = page.getByRole('navigation', { name: 'Library months' });
    const jump = async () => {
      await months.getByRole('button', { name: 'October 2024' }).click();
      await page
        .locator('.media-date-header')
        .first()
        .getByText('Oct 31, 2024', { exact: false })
        .waitFor();
      await page.locator('#media-grid[aria-busy=false]').waitFor();
    };
    await jump();
    await top.click();
    await first(0);
    assert.equal(await page.evaluate(() => window.scrollY), 0);

    // With files selected it only scrolls, so that they stay selected.
    await jump();
    await page.locator('#media-select-toggle').click();
    await grid.locator('.media-thumb').first().click();
    await page.evaluate(() => window.scrollTo(0, 1200));
    const asked = queries.length;
    await top.click();
    await page.waitForFunction(() => window.scrollY === 0);
    await page.locator('#media-bulk-count').getByText('1 selected', { exact: true }).waitFor();
    assert.equal(queries.length, asked);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

module.exports = { runRecentlyAddedScenarios };
