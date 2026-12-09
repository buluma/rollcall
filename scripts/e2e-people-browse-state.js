'use strict';
/* global document, window */
const assert = require('assert');

// Opening a person and coming back must return to the same People grid:
// filters, loaded pages and scroll position. The person page's prev/next
// must follow the grid's order, not the alphabetical persons-names list.
async function runPeopleBrowseStateScenarios(browser, signIn, baseUrl, webUrl) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    await signIn(context);
    const page = await context.newPage();
    // The smoke proxy still serves the legacy People page at "/"; serve the
    // SvelteKit document and its data endpoint from the web process instead.
    await page.route(
      (url) => url.pathname === '/' || url.pathname === '/__data.json',
      async (route) => {
        const url = new URL(route.request().url());
        return route.fulfill({
          response: await route.fetch({ url: `${webUrl}${url.pathname}${url.search}` }),
        });
      },
    );
    // Grid order (newest first) deliberately differs from persons-names order.
    const ids = Array.from({ length: 130 }, (_, i) => `p${String(130 - i).padStart(3, '0')}`);
    const person = (id) => ({ id, name: `Person ${id.slice(1)}`, count: 3, confidence: 0.9 });
    await page.route(/\/api\/media\/persons\?/, (route) => {
      const params = new URL(route.request().url()).searchParams;
      const offset = Number(params.get('offset') || 0);
      const limit = Number(params.get('limit') || 60);
      return route.fulfill({
        json: { persons: ids.slice(offset, offset + limit).map(person), total: ids.length },
      });
    });
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [...ids].sort().map(person) } }),
    );
    await page.route(/\/api\/media\/persons\/p\d+(\?|$)/, (route) => {
      const id = new URL(route.request().url()).pathname.split('/').pop();
      return route.fulfill({ json: { ...person(id), faces: [], files: [], total: 0, tags: [] } });
    });

    await page.goto(`${baseUrl}/`);
    await page.locator('.persons-grid .person-card').first().waitFor();
    await page.getByText('Filters and sorting').click();
    await page.getByRole('combobox', { name: 'Sort people by' }).selectOption('latest');
    const searchResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === '/api/media/persons' &&
        url.searchParams.get('search') === 'Person' &&
        url.searchParams.get('sort') === 'latest' &&
        url.searchParams.get('offset') === '0' &&
        response.ok()
      );
    });
    await page.getByRole('searchbox', { name: 'Search people' }).fill('Person');
    // The debounced search resets pagination, so wait for it before scrolling.
    await searchResponse;
    await page.locator('.persons-grid[aria-busy="false"]').waitFor();
    const cards = page.locator('.persons-grid .person-card');
    // Reaching the bottom of the grid loads the next page.
    for (const expected of [120, 130]) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForFunction(
        (count) => document.querySelectorAll('.persons-grid .person-card').length >= count,
        expected,
      );
    }
    await page.evaluate(() => window.scrollTo(0, 2400));
    await page.waitForFunction(() => Math.abs(window.scrollY - 2400) < 2);
    // A script click keeps the scroll position a pointer click would change.
    await page.evaluate(() =>
      document.querySelector('.persons-grid a[href="/person/p100"]').click(),
    );
    await page.waitForURL((url) => url.pathname === '/person/p100');
    assert.equal(
      await page.getByRole('link', { name: 'Next person' }).getAttribute('href'),
      '/person/p099',
      'prev/next should follow the People grid order',
    );
    assert.equal(
      await page.getByRole('link', { name: 'Previous person' }).getAttribute('href'),
      '/person/p101',
    );
    // A live prev/next control is a link, not a button, so it must get the
    // same boxed style instead of the browser's default link look.
    const navLinkStyle = await page.getByRole('link', { name: 'Next person' }).evaluate((link) => {
      const style = window.getComputedStyle(link);
      return {
        border: style.borderTopStyle,
        underline: style.textDecorationLine,
        height: link.getBoundingClientRect().height,
      };
    });
    assert.equal(navLinkStyle.border, 'solid', 'prev/next links should be boxed like the buttons');
    assert.equal(navLinkStyle.underline, 'none', 'prev/next links should not be underlined');
    assert.ok(
      navLinkStyle.height >= 28,
      `prev/next links should be control-sized, got ${navLinkStyle.height}px`,
    );

    await page.getByRole('link', { name: 'All people' }).click();
    await page.waitForURL((url) => url.pathname === '/');
    await page.waitForFunction(
      () => document.querySelectorAll('.persons-grid .person-card').length >= 130,
    );
    assert.equal(
      await page.getByRole('searchbox', { name: 'Search people' }).inputValue(),
      'Person',
    );
    // The filter panel starts collapsed, so read the select without its role.
    assert.equal(await page.locator('select[aria-label="Sort people by"]').inputValue(), 'latest');
    await page.waitForFunction(() => Math.abs(window.scrollY - 2400) < 2);
    assert.ok((await cards.count()) >= 130);
  } finally {
    await context.close();
  }
}
module.exports = { runPeopleBrowseStateScenarios };
