'use strict';
/* global document, window */

const assert = require('node:assert/strict');

// Split-screen and phone widths, all under the 768px breakpoint.
const WIDTHS = [390, 600, 708, 768];

const boxes = (page, inputSelector) =>
  page.evaluate((selector) => {
    const main = document.querySelector('#main-content main');
    const box = (element) => {
      if (!element) return null;
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return { left, right, middle: (top + bottom) / 2 };
    };
    return {
      contentRight:
        main.getBoundingClientRect().right - parseFloat(window.getComputedStyle(main).paddingRight),
      input: box(document.querySelector(selector)),
      smart: box(document.querySelector('#smart-search-toggle')),
      select: box(document.querySelector('#media-select-toggle')),
    };
  }, inputSelector);

async function runNarrowToolbarScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 708, height: 800 } });
  try {
    await signIn(context);
    const page = await context.newPage();

    for (const path of ['/library', '/vault', '/search']) {
      await page.goto(baseUrl + path);
      await page.locator('#media-select-toggle').waitFor();
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        const { contentRight, input, smart, select } = await boxes(page, '#photo-search');
        const label = `${path} at ${width}px`;
        assert(Math.abs(select.right - contentRight) <= 1, `${label}: Select ends the row`);
        assert(
          Math.abs(select.middle - input.middle) <= 1 && Math.abs(smart.middle - input.middle) <= 1,
          `${label}: search, Smart and Select should share one row`,
        );
        // Any more than the toolbar's 12px gap is space the field failed to fill.
        assert(select.left - smart.right <= 13, `${label}: search should fill the row`);
      }
    }

    await page.goto(`${baseUrl}/`);
    await page.locator('#search').waitFor();
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      const { contentRight, input } = await boxes(page, '#search');
      assert(
        Math.abs(input.right - contentRight) <= 1,
        `People at ${width}px: search should fill the row`,
      );
    }

    // The floating sidebar toggle must not cover the person page's back link.
    await page.goto(`${baseUrl}/person/p1`);
    await page.locator('.back-link').waitFor();
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      const link = await page.locator('.back-link').boundingBox();
      const toggle = await page.locator('#sidebar-toggle').boundingBox();
      assert(
        link.x >= toggle.x + toggle.width,
        `Person page at ${width}px: back link should clear the sidebar toggle`,
      );
    }
  } finally {
    await context.close();
  }
}

module.exports = { runNarrowToolbarScenarios };
