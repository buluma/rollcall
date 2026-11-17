'use strict';
/* global document, window, Event */

const assert = require('node:assert/strict');

async function runAuthShellScenarios(browser, baseUrl) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    assert.equal((await context.request.get(`${baseUrl}/api/sidebar-counts`)).status(), 401);
    for (const route of [
      '/favorites',
      '/library',
      '/vault',
      '/albums',
      '/overview',
      '/duplicates',
      '/review',
      '/person/p1',
    ]) {
      await page.goto(`${baseUrl}${route}`);
      await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
      assert.equal(await page.locator('#sidebar').count(), 0, `Sidebar must be absent on ${route}`);
      assert.equal(
        await page.locator('#review-count').count(),
        0,
        `Review count must be absent on ${route}`,
      );
    }
    await page.goto(`${baseUrl}/favorites`);
    await page.getByLabel('App password').fill('wrong-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('#sidebar').count(), 0);
    await page.getByLabel('App password').fill('fixture-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: 'Favorites' }).waitFor();
    const csrf = (await context.cookies()).find((cookie) => cookie.name === 'rollcall_csrf')?.value;
    assert(csrf, 'A successful sign-in supplies a CSRF cookie');
    const secondTab = await context.newPage();
    await secondTab.goto(`${baseUrl}/person/p1`);
    await secondTab.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
    assert.equal(await page.locator('#sidebar').count(), 0);
    assert.equal((await context.request.get(`${baseUrl}/api/sidebar-counts`)).status(), 401);
  } finally {
    await context.close();
  }

  const legacyContext = await browser.newContext();
  try {
    const page = await legacyContext.newPage();
    for (const path of ['/index.html', '/person.html?id=p1']) {
      await page.goto(`${baseUrl}${path}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.documentElement.classList.contains('auth-pending'));
      assert.equal(
        await page.locator('#sidebar').isVisible(),
        false,
        `Legacy sidebar must be hidden on ${path}`,
      );
    }
  } finally {
    await legacyContext.close();
  }

  const tokenContext = await browser.newContext();
  try {
    const page = await tokenContext.newPage();
    await page.route('**/api/auth/status', (route) => {
      const authorized = route.request().headers()['x-indexer-token'] === 'fixture-token';
      return route.fulfill({
        json: {
          configured: false,
          required: true,
          authenticated: authorized,
          via: authorized ? 'token' : null,
        },
      });
    });
    await page.route('**/api/sidebar-counts', (route) =>
      route.fulfill({ json: { unknown: 0, review: 0, inbox: 0 } }),
    );
    await page.route('**/api/media/favorites/media', (route) =>
      route.fulfill({ json: { media: [] } }),
    );
    await page.goto(`${baseUrl}/favorites`);
    await page.getByLabel('API token').fill('wrong-token');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('#sidebar').count(), 0);
    await page.getByLabel('API token').fill('fixture-token');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem('indexerToken')),
      'fixture-token',
    );
  } finally {
    await tokenContext.close();
  }

  const openContext = await browser.newContext();
  try {
    const page = await openContext.newPage();
    await page.route('**/api/auth/status', (route) =>
      route.fulfill({
        json: { configured: false, required: false, authenticated: false, via: null },
      }),
    );
    await page.route('**/api/sidebar-counts', (route) =>
      route.fulfill({ json: { unknown: 0, review: 0, inbox: 0 } }),
    );
    await page.route('**/api/media/favorites/media', (route) =>
      route.fulfill({ json: { media: [] } }),
    );
    await page.goto(`${baseUrl}/favorites`);
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('heading', { name: 'Welcome back' }).count(), 0);
  } finally {
    await openContext.close();
  }
}

module.exports = { runAuthShellScenarios };
