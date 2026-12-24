'use strict';
/* global document, window */

const assert = require('node:assert/strict');

const PAGES = {
  '/': 'People',
  '/library': 'Library',
  '/search': 'Search',
  '/vault': 'Vault',
  '/albums': 'Albums',
  '/favorites': 'Favorites',
  '/overview': 'Slideshow',
  '/review': 'Review',
  '/duplicates': 'Duplicates',
  '/following': 'Following',
  '/downloads': 'Downloads',
  '/maintenance': 'Maintenance',
};

async function runTopBarScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.route('**/tiktok/following?*', (route) =>
      route.fulfill({ json: { username: 'owner', total: 0, users: [], hasMore: false } }),
    );
    for (const [path, title] of Object.entries(PAGES)) {
      await page.goto(baseUrl + path);
      const bar = page.locator('.app-top-bar');
      await bar.getByText('Connected', { exact: true }).waitFor();
      assert.equal(await bar.count(), 1, `${path} should have one top bar`);
      await bar.getByRole('heading', { name: title, level: 1, exact: true }).waitFor();
      // The bar carries the title, so neither it nor the brand appears twice.
      assert.equal(await page.locator('#main-content h1').count(), 1, `${path} titles`);
      assert.equal(await page.locator('.rollcall-wordmark').count(), 1, `${path} wordmarks`);
      // The fixture is small, so make every page tall enough to scroll. Pages
      // still loading can re-render or restore their own scroll position, so
      // keep scrolling until it holds and measure in that same frame.
      const measured = await page.waitForFunction(() => {
        const main = document.querySelector('#main-content main');
        const element = document.querySelector('.app-top-bar');
        if (!main || !element) return null;
        main.style.minHeight = '3000px';
        window.scrollTo(0, 1000);
        if (window.scrollY !== 1000) return null;
        const { top, left, width, height } = element.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        return { top, onTop: element.contains(hit) };
      });
      const { top, onTop } = await measured.jsonValue();
      assert.equal(top, 0, `${path} top bar should stay at the top while scrolling`);
      assert(onTop, `${path} content should scroll under the top bar`);
    }

    // The floating month label must sit below the bar instead of behind it.
    const gap = await page.evaluate(() => {
      const label = document.createElement('div');
      label.className = 'date-sticky-indicator';
      label.textContent = 'December 2026';
      document.querySelector('#main-content main').append(label);
      const bar = document.querySelector('.app-top-bar').getBoundingClientRect();
      const result = label.getBoundingClientRect().top - bar.bottom;
      label.remove();
      return result;
    });
    assert(gap >= 0, `month label should clear the top bar (gap ${gap}px)`);

    // The person page keeps its own sticky header.
    await page.goto(`${baseUrl}/person/p1`);
    await page.locator('#sticky-top').waitFor();
    assert.equal(await page.locator('.app-top-bar').count(), 0);

    // Phones float the sidebar toggle over the page's top-left corner.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/library`);
    const title = await page.locator('.app-top-bar h1').boundingBox();
    const toggle = await page.locator('#sidebar-toggle').boundingBox();
    assert(title.x >= toggle.x + toggle.width, 'title should clear the sidebar toggle');
  } finally {
    await context.close();
  }
}

module.exports = { runTopBarScenarios };
