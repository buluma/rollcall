'use strict';
/* global document, window, PageTransitionEvent */

const assert = require('node:assert/strict');
const pages = ['/', '/person.html?id=p1'];

async function ready(page) {
  await page.waitForFunction(
    () => window.rollcallSidebar && document.getElementById('unknown-count').textContent === '1',
  );
}

async function drawer(page, open) {
  await page.waitForFunction(
    (expected) => document.getElementById('sidebar').classList.contains('mobile-open') === expected,
    open,
  );
  await page
    .locator('.sidebar-nav .sidebar-label')
    .first()
    .waitFor({ state: open ? 'visible' : 'hidden' });
  assert.equal(await page.locator('#sidebar-backdrop').isVisible(), open);
  assert.equal(await page.locator('.sidebar-nav .sidebar-label').first().isVisible(), open);
}

async function collapsed(page, expected) {
  await page.waitForFunction(
    (value) => document.getElementById('sidebar').classList.contains('collapsed') === value,
    expected,
  );
  await page
    .locator('.sidebar-nav .sidebar-label')
    .first()
    .waitFor({ state: expected ? 'hidden' : 'visible' });
  assert.equal(await page.locator('.sidebar-nav .sidebar-label').first().isVisible(), !expected);
  assert.equal(await page.locator('#sidebar-backdrop').isVisible(), false);
  assert.equal(
    await page
      .locator('#main-content')
      .evaluate((element) => element.classList.contains('expanded')),
    expected,
  );
}

async function runSidebarScenarios(browser, signIn, baseUrl) {
  async function context(options = {}) {
    const result = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
    await signIn(result);
    return result;
  }

  const desktop = await context();
  try {
    const page = await desktop.newPage();
    for (const url of pages) {
      await page.goto(baseUrl + url);
      await ready(page);
      await collapsed(page, false);
      await page.locator('#sidebar-toggle').click();
      await collapsed(page, true);
      await page.reload();
      await ready(page);
      await collapsed(page, true);

      // Resizing uses a drawer without overwriting the desktop preference.
      await page.setViewportSize({ width: 390, height: 844 });
      await drawer(page, false);
      await page.locator('#sidebar-toggle').click();
      await drawer(page, true);
      await page.setViewportSize({ width: 1280, height: 900 });
      await collapsed(page, true);
      await page.locator('#sidebar-toggle').click();
      await collapsed(page, false);
    }
    await page.locator('#sidebar-toggle').click();
    await page.goto(baseUrl + '/');
    await ready(page);
    await collapsed(page, true);
  } finally {
    await desktop.close();
  }

  const mobile = await context({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const page = await mobile.newPage();
    for (const url of pages) {
      await page.goto(baseUrl + url);
      await ready(page);
      await drawer(page, false);
      await page.locator('#sidebar-toggle').tap();
      await drawer(page, true);
      const bounds = await page.locator('#sidebar').boundingBox();
      assert(
        bounds.width > 60 && bounds.width < 390,
        'drawer should leave room for an outside tap',
      );
      await page.locator('#sidebar-backdrop').tap({ position: { x: 360, y: 100 } });
      await drawer(page, false);
      await page.locator('#sidebar-toggle').tap();
      await drawer(page, true);
      await page.locator('.sidebar-item[data-tab="review"]').tap();
      await page.waitForURL(/\/review/);
      await page
        .locator('.sidebar-item[href="/review"][aria-current="page"]')
        .waitFor({ state: 'attached' });
      assert.equal(
        await page
          .locator('#sidebar')
          .evaluate((element) => element.classList.contains('mobile-open')),
        false,
      );
      await page.reload();
      await page
        .locator('.sidebar-item[href="/review"][aria-current="page"]')
        .waitFor({ state: 'attached' });
      assert.equal(
        await page
          .locator('#sidebar')
          .evaluate((element) => element.classList.contains('mobile-open')),
        false,
      );
    }
  } finally {
    await mobile.close();
  }

  for (const url of pages) {
    const outage = await context();
    try {
      const page = await outage.newPage();
      await page.clock.install();
      let phase = 'busy';
      let count = 1;
      let countRequests = 0;
      await page.route('**/api/media/index-status', async (route) => {
        if (phase === 'offline') return route.abort('connectionfailed');
        await route.fulfill({
          status: phase === 'unavailable' ? 503 : 200,
          json: {
            sidecar: 'fixture',
            model: 'buffalo_l',
            running: phase === 'busy',
            done: 1,
            total: 2,
            phase: 'detect',
          },
        });
      });
      await page.route('**/api/sidebar-counts', async (route) => {
        countRequests++;
        if (phase === 'offline') return route.abort('connectionfailed');
        await route.fulfill({
          status: phase === 'unavailable' ? 503 : 200,
          json: { unknown: count, review: count },
        });
      });
      await page.goto(baseUrl + url);
      await ready(page);
      await page.locator('#sidebar-jobs').waitFor({ state: 'visible' });
      for (const failure of ['unavailable', 'offline']) {
        phase = failure;
        const completed =
          failure === 'offline'
            ? page.waitForEvent('requestfailed', {
                predicate: (request) => request.url().endsWith('/api/media/index-status'),
              })
            : page.waitForResponse(
                (response) =>
                  response.url().endsWith('/api/media/index-status') && response.status() === 503,
              );
        await Promise.all([completed, page.clock.runFor(15_010)]);
        await page.waitForFunction(
          () => document.getElementById('system-status-details').dataset.state === 'error',
        );
        assert.equal(await page.locator('#sidebar-jobs').isVisible(), false);
        assert.equal(
          await page.locator('#unknown-count').textContent(),
          '1',
          'outage should retain the last good counts',
        );
        assert.equal(
          await page.locator('#auth-dialog').isVisible(),
          false,
          'polling failures must not prompt for sign-in',
        );
      }
      phase = 'healthy';
      count = 0;
      await page.clock.runFor(15_010);
      await page.waitForFunction(
        () =>
          document.getElementById('system-status-details').dataset.state === 'healthy' &&
          document.getElementById('unknown-count').hidden,
      );
      assert.equal(await page.locator('#review-count').isVisible(), false);
      assert.equal(
        await page
          .locator('#status-bar')
          .evaluate((element) => element.classList.contains('error')),
        false,
      );

      // Exercise the page lifecycle used when back/forward restores a cached page.
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
      );
      count = 2;
      const pausedRequests = countRequests;
      await page.clock.runFor(15_010);
      assert.equal(countRequests, pausedRequests, 'pagehide must stop polling');
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
      );
      await page.waitForFunction(
        () => document.getElementById('unknown-count').textContent === '2',
      );
      await Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/api/sidebar-counts')),
        page.evaluate(() =>
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
        ),
      ]);
      const resumedRequests = countRequests;
      count = 3;
      await page.clock.runFor(15_010);
      // The mock reports unknown and review as 3 each, and the badge sums them.
      await page.waitForFunction(() => document.getElementById('review-count').textContent === '6');
      assert.equal(countRequests - resumedRequests, 1, 'pageshow must not duplicate polling');
    } finally {
      await outage.close();
    }
  }

  const history = await context();
  try {
    const page = await history.newPage();
    await page.goto(baseUrl + '/?tab=people');
    await ready(page);
    await page.locator('.person-card').first().click();
    await page.waitForURL(/person\.html/);
    await ready(page);
    await page.locator('.sidebar-item[data-tab="review"]').click();
    await page.waitForURL(/\/review/);
    await page.locator('.sidebar-item[href="/review"][aria-current="page"]').waitFor();
    for (const name of ['New media', 'Unknown people', 'Possible matches']) {
      const tab = page.getByRole('button', { name, exact: true });
      await tab.click();
      const colors = await tab.evaluate((element) => {
        const style = window.getComputedStyle(element);
        return { color: style.color, background: style.backgroundColor };
      });
      assert.notEqual(
        colors.color,
        colors.background,
        `${name} text must contrast with its background`,
      );
      assert.equal(await tab.getAttribute('aria-pressed'), 'true');
    }
    await page.getByRole('button', { name: 'Unknown people', exact: true }).click();
    const row = page.locator('.review-input-row').first();
    await row.waitFor();
    const alignment = await row.evaluate((element) => {
      const [input, button] = element.children;
      const a = input.getBoundingClientRect(),
        b = button.getBoundingClientRect();
      return { top: Math.abs(a.top - b.top), bottom: Math.abs(a.bottom - b.bottom) };
    });
    assert(alignment.top < 2 && alignment.bottom < 2, 'Review inputs and buttons should align');
    await page.goBack();
    await page.waitForURL(/person\.html/);
    await ready(page);
    await page.goBack();
    await page.waitForURL(/tab=people/);
    await page.locator('.sidebar-item[data-tab="people"][aria-current="page"]').waitFor();
    await page.goForward();
    await page.waitForURL(/person\.html/);
    await ready(page);
    await page.goForward();
    await page.waitForURL(/\/review/);
    await page.locator('.sidebar-item[href="/review"][aria-current="page"]').waitFor();
  } finally {
    await history.close();
  }
}

module.exports = { runSidebarScenarios };
