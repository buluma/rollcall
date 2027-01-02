'use strict';
/* global window */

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
      '/search',
      '/albums',
      '/overview',
      '/following',
      '/maintenance',
      '/duplicates',
      '/review',
      '/person/p1',
    ]) {
      await page.goto(`${baseUrl}${route}`);
      await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
      assert.equal(await page.title(), 'Sign in · Rollcall');
      assert(
        await page
          .getByLabel('App password')
          .evaluate((input) => input === input.ownerDocument.activeElement),
      );
      assert.equal(await page.locator('#sidebar').count(), 0, `Sidebar must be absent on ${route}`);
      assert.equal(
        await page.locator('#review-count').count(),
        0,
        `Review count must be absent on ${route}`,
      );
    }
    const deepLink = `${baseUrl}/favorites?sort=name`;
    const password = page.getByLabel('App password');
    await page.route('**/api/auth/status', (route) => route.abort(), { times: 1 });
    await page.goto(deepLink);
    await page.getByRole('heading', { name: 'Unable to connect' }).waitFor();
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
    assert.equal(await page.title(), 'Sign in · Rollcall');
    assert(await password.evaluate((input) => input === input.ownerDocument.activeElement));

    await password.fill('wrong-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('#sidebar').count(), 0);
    assert.equal(await page.title(), 'Sign in · Rollcall');
    assert.equal(
      await password.evaluate((input) => input === input.ownerDocument.activeElement),
      false,
    );
    await password.fill('fixture-password');
    await password.press('Enter');
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: 'Favorites' }).waitFor();
    assert.equal(page.url(), deepLink);
    assert.equal(await page.title(), 'Favorites · Rollcall');
    await page.getByRole('button', { name: 'Sign out' }).waitFor();
    await page.getByText(/^Media: (?!…)/).waitFor();
    await page.locator('.system-status[data-state="healthy"]').waitFor();
    const csrf = (await context.cookies()).find((cookie) => cookie.name === 'rollcall_csrf')?.value;
    assert(csrf, 'A successful sign-in supplies a CSRF cookie');
    const secondTab = await context.newPage();
    // Signing out lives only in the sidebar, not in page headers.
    for (const [route, ready] of [
      ['/', secondTab.getByRole('heading', { name: 'People' })],
      ['/person/p1', secondTab.locator('#person-title')],
    ]) {
      await secondTab.goto(`${baseUrl}${route}`);
      await ready.waitFor();
      const signOutButtons = secondTab.getByRole('button', { name: 'Sign out' });
      assert.equal(await signOutButtons.count(), 1, `One Sign out button on ${route}`);
      assert.equal(
        await signOutButtons.evaluate((button) => button.classList.contains('sidebar-auth-action')),
        true,
        `The Sign out button on ${route} must be the sidebar's`,
      );
    }
    await page.getByRole('button', { name: 'Sign out' }).click();
    await secondTab.getByRole('heading', { name: 'Welcome back' }).waitFor();
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
    assert.equal(await page.locator('#sidebar').count(), 0);
    assert.equal((await context.request.get(`${baseUrl}/api/sidebar-counts`)).status(), 401);
  } finally {
    await context.close();
  }

  // Old bookmarks to the retired legacy pages land on the signed-out shell.
  const legacyContext = await browser.newContext();
  try {
    const page = await legacyContext.newPage();
    for (const [path, pathname] of [
      ['/index.html', '/'],
      ['/person.html?id=p1', '/person/p1'],
    ]) {
      await page.goto(`${baseUrl}${path}`);
      await page.waitForURL((url) => url.pathname === pathname);
      await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
      assert.equal(await page.locator('#sidebar').count(), 0, `Sidebar must be absent on ${path}`);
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
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [] } }),
    );
    await page.route('**/api/media/media-list?*', (route) =>
      route.fulfill({ json: { files: [], total: 0 } }),
    );
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: [] } }),
    );
    await page.route('**/api/media/index-status', (route) =>
      route.fulfill({ json: { sidecar: 'ok', model: 'test', running: false } }),
    );
    await page.route('**/api/media/storage-stats', (route) =>
      route.fulfill({ json: { mediaBytes: 1024 } }),
    );
    await page.route('**/api/media/photo-sets/current', (route) =>
      route.fulfill({ json: { sets: [] } }),
    );
    await page.goto(`${baseUrl}/favorites`);
    const token = page.getByLabel('API token');
    await token.waitFor();
    assert.equal(await page.title(), 'Sign in · Rollcall');
    assert(await token.evaluate((input) => input === input.ownerDocument.activeElement));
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
    await page.getByText('Media: 1.0 KB').waitFor();
    await page.getByRole('button', { name: 'Forget token' }).click();
    await page.getByRole('heading', { name: 'Welcome back' }).waitFor();
    assert.equal(await page.evaluate(() => window.localStorage.getItem('indexerToken')), null);
  } finally {
    await tokenContext.close();
  }

  const openContext = await browser.newContext();
  try {
    const page = await openContext.newPage();
    await page.route('**/api/media/index-status', (route) =>
      route.fulfill({ json: { sidecar: 'ok', model: 'test', running: false } }),
    );
    let authRequests = 0;
    let storageRequests = 0;
    let holdPeople = false;
    let releasePeople;
    const peopleGate = new Promise((resolve) => {
      releasePeople = resolve;
    });
    let gridWasVisibleAtStorageRequest = false;
    await page.route('**/api/media/storage-stats', async (route) => {
      storageRequests++;
      gridWasVisibleAtStorageRequest = await page
        .getByRole('region', { name: 'People', exact: true })
        .isVisible();
      await route.fulfill({ json: { mediaBytes: 1024 } });
    });
    await page.route('**/api/auth/status', (route) => {
      authRequests++;
      return route.fulfill({
        json: { configured: false, required: false, authenticated: false, via: null },
      });
    });
    await page.route('**/api/media/persons?*', async (route) => {
      if (holdPeople) await peopleGate;
      await route.fulfill({
        json: { persons: [{ id: 'p1', name: 'Fixture Person', count: 2 }], total: 1 },
      });
    });
    await page.route('**/api/media/media-list?*', (route) =>
      route.fulfill({ json: { files: [], total: 0 } }),
    );
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: [] } }),
    );
    await page.route('**/api/media/photo-sets/current', (route) =>
      route.fulfill({ json: { sets: [] } }),
    );
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [] } }),
    );
    await page.route('**/api/sidebar-counts', (route) =>
      route.fulfill({ json: { unknown: 0, review: 0, inbox: 0 } }),
    );
    await page.goto(`${baseUrl}/`);
    await page.getByText('Media: 1.0 KB').waitFor();
    assert.equal(authRequests, 1, 'People should reuse the shell session check');
    assert(gridWasVisibleAtStorageRequest, 'Storage should start after the People grid renders');
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('heading', { name: 'Welcome back' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Sign out' }).count(), 0);

    const refreshedStorage = page.waitForResponse('**/api/media/storage-stats');
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    await refreshedStorage;
    assert.equal(storageRequests, 2);

    await page.goto(`${baseUrl}/favorites`);
    await page.getByRole('heading', { name: 'Favorites' }).waitFor();
    await page.locator('#sidebar').waitFor({ state: 'visible' });
    await page.getByText('Media: 1.0 KB').waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Welcome back' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Sign out' }).count(), 0);

    holdPeople = true;
    try {
      await page.goto(`${baseUrl}/`);
      const loading = page.getByRole('status', { name: 'Loading people' });
      await loading.waitFor();
      await page.getByText('Media: 1.0 KB').waitFor({ timeout: 10000 });
      assert(await loading.isVisible());
    } finally {
      releasePeople();
    }
    await page.getByRole('region', { name: 'People', exact: true }).waitFor();
  } finally {
    await openContext.close();
  }
}

module.exports = { runAuthShellScenarios };
