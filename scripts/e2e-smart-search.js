'use strict';
/* global document */
const assert = require('assert');

// Library "Smart" (CLIP) search: the toggle switches /media-list into
// similarity ranking, keeps that order on screen, and degrades to a
// message next to the search box when the sidecar is down (the fixture
// server points ROLLCALL_SIDECAR_URL at a dead port).
async function runSmartSearchScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const listRequests = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/media/media-list' && url.searchParams.get('limit') !== '1') {
        listRequests.push(url.searchParams);
      }
    });
    const lastList = () => listRequests.at(-1);
    const searchBox = page.getByRole('searchbox', { name: 'Search media' });
    const toggle = page.getByRole('button', { name: 'Smart', exact: true });
    const status = page.locator('#smart-search-status');

    // Sidecar down: the request goes out as a smart search, and the failure
    // shows next to the search box rather than as a page error.
    await page.goto(`${baseUrl}/library`);
    await searchBox.fill('red dress');
    await page.waitForTimeout(500);
    await toggle.click();
    await status.getByText('Smart search is unavailable right now').waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(lastList().get('smart'), '1');
    assert.equal(lastList().get('search'), 'red dress');
    assert.equal(await page.getByRole('alert').count(), 0);

    // The choice survives a reload, like the other Library browse state.
    await page.reload();
    await page.getByRole('button', { name: 'Smart', exact: true, pressed: true }).waitFor();
    await page.waitForFunction(
      () => document.getElementById('photo-search')?.value === 'red dress',
    );

    // Turning it off goes back to plain caption/name search.
    await toggle.click();
    await page.waitForFunction(() => !document.getElementById('smart-search-status'));
    await page.waitForTimeout(300);
    assert.equal(lastList().has('smart'), false);

    // Sidecar up (mocked): results keep the server's similarity order, no
    // sort is sent, and partial coverage is called out.
    let realFiles = [];
    await page.route('**/api/media/media-list?*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('smart') !== '1') return route.continue();
      if (!realFiles.length) {
        const plain = new URL(url);
        plain.searchParams.delete('smart');
        plain.searchParams.delete('search');
        realFiles = (await (await route.fetch({ url: plain.toString() })).json()).files;
      }
      const ranked = [...realFiles]
        .reverse()
        .map((file, i) => ({ ...file, score: 0.3 - i * 0.01 }));
      return route.fulfill({
        json: {
          files: ranked,
          total: ranked.length,
          offset: 0,
          limit: ranked.length,
          vaultCounts: { vaulted: 0, unvaulted: ranked.length },
          typeCounts: {},
          smart: { embedded: 1, total: ranked.length + 1 },
        },
      });
    });
    await toggle.click();
    await status.getByText(/Smart search covers 1 of \d+ items so far/).waitFor();
    assert.equal(lastList().has('sort'), false);
    const shownOrder = await page.$$eval('#media-grid .media-card[data-url]', (cards) =>
      cards.map((card) => card.getAttribute('data-url')),
    );
    assert.deepEqual(
      shownOrder,
      [...realFiles].reverse().map((file) => file.url),
    );
  } finally {
    await context.close();
  }
}

module.exports = { runSmartSearchScenarios };
