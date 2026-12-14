'use strict';
/* global document, window */

const assert = require('node:assert/strict');
const pages = ['/', '/person/p1'];

async function ready(page) {
  await page.locator('#sidebar .sidebar-item').first().waitFor({ state: 'attached' });
  await page.locator('#review-count').waitFor({ state: 'attached' });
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
  assert.equal(await page.locator('.sidebar-backdrop').isVisible(), open);
  assert.equal(await page.locator('.sidebar-nav .sidebar-label').first().isVisible(), open);
  assert.equal(await page.locator('.sidebar-header h1').isVisible(), open);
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
  assert.equal(await page.locator('.sidebar-header h1').isVisible(), !expected);
  assert.equal(await page.locator('.sidebar-backdrop').count(), 0);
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
      if (url === '/') {
        const review = page.locator('.sidebar-item[href="/review"] .sidebar-label');
        assert.equal(await review.innerText(), 'Review queues');
        const wordmark = (selector) =>
          page.locator(selector).evaluate((element) => {
            const { color, fontFamily, fontSize, fontWeight, letterSpacing } =
              window.getComputedStyle(element);
            return {
              text: element.textContent,
              color,
              fontFamily,
              fontSize,
              fontWeight,
              letterSpacing,
            };
          });
        const sidebar = '.sidebar-header h1';
        const header = '.people-header a';
        assert.deepEqual(await wordmark(sidebar), await wordmark(header));
        assert.deepEqual(await wordmark(`${sidebar} span`), await wordmark(`${header} span`));
      }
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
    const queues = page.getByRole('link', { name: 'Review queues', exact: true });
    assert.equal(await queues.count(), 1);
    await queues.click();
    await page.waitForURL((url) => url.pathname === '/review');
    await page.locator('.sidebar-item[href="/review"][aria-current="page"]').waitFor();
    // Review opens on New media; the other queues are one click away.
    await page.getByRole('button', { name: 'New media', pressed: true }).waitFor();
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
      await page.locator('.sidebar-backdrop').tap({ position: { x: 360, y: 100 } });
      await drawer(page, false);
      await page.locator('#sidebar-toggle').tap();
      await drawer(page, true);
      await page.locator('.sidebar-item[href="/review"]').tap();
      await page.waitForURL(/\/review/);
      await page
        .locator('.sidebar-item[href="/review"][aria-current="page"]')
        .waitFor({ state: 'attached' });
      await drawer(page, false);
      await page.reload();
      await page
        .locator('.sidebar-item[href="/review"][aria-current="page"]')
        .waitFor({ state: 'attached' });
      await drawer(page, false);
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
        if (phase === 'offline') return route.abort('connectionfailed');
        await route.fulfill({
          status: phase === 'unavailable' ? 503 : 200,
          json: { unknown: count, review: count },
        });
      });
      await page.goto(baseUrl + url);
      await ready(page);
      await page.locator('.sidebar-jobs').waitFor({ state: 'visible' });
      for (const failure of ['unavailable', 'offline']) {
        phase = failure;
        await page.clock.runFor(15_010);
        await page.locator('.system-status[data-state="error"]').waitFor({ state: 'attached' });
        assert.equal(await page.locator('.sidebar-jobs').count(), 0);
        assert.equal(
          await page.getByRole('heading', { name: 'Welcome back' }).count(),
          0,
          'polling failures must not sign the user out',
        );
      }
      phase = 'healthy';
      count = 3;
      await page.clock.runFor(15_010);
      await page.locator('.system-status[data-state="healthy"]').waitFor({ state: 'attached' });
      // The mock reports unknown and review as 3 each, and the badge sums them.
      await page.waitForFunction(
        () => document.getElementById('review-count')?.textContent === '6',
      );
      count = 0;
      await page.clock.runFor(15_010);
      await page.locator('#review-count').waitFor({ state: 'detached' });
    } finally {
      await outage.close();
    }
  }

  const history = await context();
  try {
    const page = await history.newPage();
    await page.goto(baseUrl + '/?tab=people');
    await page.waitForURL((url) => url.pathname === '/' && !url.search);
    await ready(page);
    await page.locator('.person-card-image-link').first().click();
    await page.waitForURL((url) => url.pathname === '/person/smoke-person');
    await ready(page);
    await page.getByRole('link', { name: 'Review queues', exact: true }).click();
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
    await page.waitForURL((url) => url.searchParams.get('queue') === 'unknown');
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
    await page.waitForURL((url) => url.pathname === '/person/smoke-person');
    await ready(page);
    await page.goBack();
    await page.waitForURL((url) => url.pathname === '/');
    await page.locator('.sidebar-item[href="/"][aria-current="page"]').waitFor();
    await page.goForward();
    await page.waitForURL((url) => url.pathname === '/person/smoke-person');
    await ready(page);
    await page.goForward();
    await page.waitForURL(/\/review/);
    await page.locator('.sidebar-item[href="/review"][aria-current="page"]').waitFor();
    // Switching queues rewrites this entry's URL. Returning to it must render
    // Review again, not just change the address bar over the previous page.
    await page.locator('.sidebar-item[href="/"]').click();
    await page.waitForURL((url) => url.pathname === '/');
    await page.locator('.person-card-image-link').first().waitFor();
    await page.goBack();
    await page.waitForURL(/\/review\?queue=unknown/);
    await page.getByRole('button', { name: 'Unknown people', exact: true }).waitFor();
    assert.equal(await page.locator('.person-card-image-link').count(), 0);
  } finally {
    await history.close();
  }
}

module.exports = { runSidebarScenarios };
