'use strict';
const assert = require('assert');

// "Seen on screen" on the Search page: tiles for labels OCR read in several
// files, which filter the results. OCR is off in the fixture, so the labels
// and the filtered list are stubbed; tests/faceRoutes.test.js covers both routes.
async function runScreenLabelScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const first = page.getByRole('button', { name: 'Open image first.jpg' });
    const second = page.getByRole('button', { name: 'Open image second.jpg' });
    const section = page.getByRole('region', { name: 'Seen on screen' });
    const tile = (name) => section.getByRole('button', { name });
    const covers = ['/media-files/first.jpg'];
    const all = [
      { label: 'lakehouse.com', kind: 'site', count: 1200, covers },
      { label: '@garden_club', kind: 'handle', count: 9, covers },
      ...[8, 7, 6, 5, 4].map((count) => ({
        label: `@keeper_${count}`,
        kind: 'handle',
        count,
        covers,
      })),
      { label: 'CapCut', kind: 'app', count: 3, covers },
    ];
    const asked = [];
    await page.route('**/api/media/screen-labels*', (route) => {
      const vault = new URL(route.request().url()).searchParams.get('vault');
      asked.push(vault);
      return route.fulfill({ json: { labels: vault === 'unvaulted' ? all.slice(1, 3) : all } });
    });
    await page.route('**/api/media/media-list?*', async (route) => {
      const label = new URL(route.request().url()).searchParams.get('label');
      if (!label) return route.continue();
      assert.equal(label, '@garden_club');
      return route.fulfill({
        json: {
          files: [{ url: '/media-files/first.jpg', type: 'image' }],
          total: 1,
          typeCounts: { image: 1 },
        },
      });
    });

    // The most common six at first, the rest by kind on request.
    await page.goto(`${baseUrl}/search`);
    await tile('lakehouse.com, 1200 files').waitFor();
    assert.equal(await section.locator('.screen-label').count(), 6);
    await section.getByRole('button', { name: 'Show all 8' }).click();
    await tile('CapCut, 3 files').waitFor();
    assert.deepEqual(await section.locator('h3').allTextContents(), ['Sites', 'Handles', 'Apps']);
    await section.getByRole('button', { name: 'Show fewer' }).click();
    assert.equal(await section.locator('.screen-label').count(), 6);

    // A tile filters the results, in the URL and as a pill.
    await second.waitFor();
    await tile('@garden_club, 9 files').click();
    await second.waitFor({ state: 'detached' });
    await first.waitFor();
    await page.waitForURL((url) => url.search === '?label=%40garden_club');
    assert.equal(await tile('@garden_club, 9 files').getAttribute('aria-pressed'), 'true');
    await page.reload();
    await first.waitFor();
    assert.equal(await second.count(), 0);
    await page.getByRole('button', { name: 'Remove filter: On screen: @garden_club' }).click();
    await second.waitFor();
    await page.waitForURL((url) => url.search === '');

    // The labels follow where the search looks.
    await page.locator('#library-panel-0').getByRole('button', { name: 'Library' }).click();
    await tile('lakehouse.com, 1200 files').waitFor({ state: 'detached' });
    assert.equal(asked.at(-1), 'unvaulted');
    await page.locator('#library-panel-0').getByRole('button', { name: 'Everywhere' }).click();
    await tile('lakehouse.com, 1200 files').waitFor();

    // Locking the Vault takes its labels away at once, before the reload answers.
    await page.unroute('**/api/media/screen-labels*');
    let answer;
    const held = new Promise((resolve) => (answer = resolve));
    await page.route('**/api/media/screen-labels*', async (route) => {
      await held;
      return route.fulfill({ json: { labels: [] } });
    });
    await page.evaluate(() => globalThis.dispatchEvent(new Event('rollcall-vault-locked')));
    await section.waitFor({ state: 'detached' });
    answer();

    // The Library has no such section.
    await page.goto(`${baseUrl}/library`);
    await first.waitFor();
    assert.equal(await section.count(), 0);
  } finally {
    await context.close();
  }
}
module.exports = { runScreenLabelScenarios };
