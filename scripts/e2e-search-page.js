'use strict';
const assert = require('assert');

// The Search page (RC-122): Library and Vault together, size and date ranges
// that combine, all of it in the URL and apart from the Library's own filters.
// Fixture posts: first.jpg on 2025-01-01, second.jpg on 2024-12-01, both tiny.
async function runSearchPageScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const first = page.getByRole('button', { name: 'Open image first.jpg' });
    const second = page.getByRole('button', { name: 'Open image second.jpg' });
    const gone = (locator) => locator.waitFor({ state: 'detached' });
    const chip = (name) =>
      page.locator('#library-panel-0').getByRole('button', { name, exact: true });
    const waitForQuery = (expected) =>
      page.waitForURL((url) => url.search === expected, { timeout: 5000 });

    // A file in the Vault is found next to one in the Library.
    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select first.jpg' }).check();
    await page.getByRole('button', { name: 'Add to Vault' }).click();
    await page.getByText('Added 1 file to the Vault.').waitFor();
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Search', exact: true })
      .click();
    await page.waitForURL(`${baseUrl}/search`);
    await first.waitFor();
    await second.waitFor();
    await page
      .getByText(/Photo · .* · \d+(\.\d+)? (B|KB)/)
      .first()
      .waitFor();

    await chip('Vault').click();
    await gone(second);
    await waitForQuery('?in=vault');
    await chip('Library').click();
    await gone(first);
    await second.waitFor();
    await chip('Everywhere').click();
    await first.waitFor();

    // Sizes: presets, then a range typed backwards.
    await chip('Above 10 MB').click();
    await page.getByText('No matching media.').waitFor();
    await waitForQuery('?minMb=10');
    assert.equal(await page.getByLabel('Smallest size in MB').inputValue(), '10');
    await chip('Below 10 MB').click();
    await second.waitFor();
    await waitForQuery('?maxMb=10');
    await page.getByLabel('Smallest size in MB').fill('25');
    await page.getByLabel('Smallest size in MB').press('Enter');
    await waitForQuery('?minMb=10&maxMb=25');
    await page.getByText('No matching media.').waitFor();
    assert.equal(await chip('Below 10 MB').getAttribute('aria-pressed'), 'false');
    await chip('Any size').click();
    await first.waitFor();

    // Likely outdoors: the fixture has no CLIP vectors, so the real server finds
    // nothing and says why. Then a result, and back to everything.
    await chip('Likely outdoors').click();
    await waitForQuery('?place=outdoors');
    await page.getByText('No matching media.').waitFor();
    const outdoorsNote = page.locator('#search-outdoors-note');
    await outdoorsNote.getByText(/files are left out because Rollcall has not analysed/).waitFor();
    assert.equal(await chip('Likely outdoors').getAttribute('aria-pressed'), 'true');
    await page.route('**/api/media/media-list?*', (route) => {
      assert.equal(new URL(route.request().url()).searchParams.get('place'), 'outdoors');
      return route.fulfill({
        json: {
          files: [{ url: '/media-files/first.jpg', type: 'image', size: 1, outdoorScore: 0.02 }],
          total: 1,
          typeCounts: { image: 1 },
          outdoors: { total: 2, embedded: 2 },
        },
      });
    });
    await page.reload();
    await first.waitFor();
    assert.equal(await second.count(), 0);
    await outdoorsNote.getByText('misses many outdoor files').waitFor();
    assert.doesNotMatch(await outdoorsNote.textContent(), /left out/);
    await page.unroute('**/api/media/media-list?*');
    await page.locator('#library-active-filters .active-filter-pill').click();
    await second.waitFor();
    await waitForQuery('');
    assert.equal(await outdoorsNote.count(), 0);

    // Lengths: photos have none, and typed text shows how it was read.
    await chip('Over 1 min').click();
    await waitForQuery('?minSec=60');
    await page.getByText('No matching media.').waitFor();
    const longest = page.getByLabel('Longest length, as minutes:seconds');
    await longest.fill('2');
    await longest.press('Enter');
    await waitForQuery('?minSec=60&maxSec=120');
    assert.equal(await longest.inputValue(), '2:00');
    await longest.fill('soon');
    await longest.press('Enter');
    await waitForQuery('?minSec=60');
    assert.equal(await longest.inputValue(), '');
    await chip('Any length').click();
    await first.waitFor();
    await page.route('**/api/media/media-list?*', (route) =>
      route.fulfill({
        json: {
          files: [{ url: '/media-files/long.mp4', type: 'video', size: 5242880, duration: 754.2 }],
          total: 1,
          typeCounts: { video: 1 },
        },
      }),
    );
    await page.locator('#media-sort').selectOption('duration-desc');
    await page.getByText('5.0 MB · 12:34').waitFor();
    await page.unroute('**/api/media/media-list?*');
    await page.locator('#media-sort').selectOption('date-desc');
    await first.waitFor();

    // Dates combine with the rest and replace the preset.
    await page.locator('#media-date-filter').selectOption('older');
    await waitForQuery('?date=older');
    await page.getByLabel('From date').fill('2024-12-20');
    await gone(second);
    await waitForQuery('?from=2024-12-20');
    await chip('Below 10 MB').click();
    await chip('Photos').click();
    await page.locator('#media-sort').selectOption('size-desc');
    await waitForQuery('?type=image&maxMb=10&from=2024-12-20&sort=size-desc');
    // Sizes are not grouped by day; the old list keeps its dates until then.
    await page.locator('.media-date-header').first().waitFor({ state: 'detached' });

    // The URL is the whole search, in a reload and in a fresh tab.
    await page.reload();
    await first.waitFor();
    assert.equal(await second.count(), 0);
    assert.deepEqual(
      await page.locator('#library-active-filters .active-filter-pill').allTextContents(),
      ['Type: Photos×', 'Below 10 MB×', 'From 2024-12-20×'],
    );

    // The Library keeps its own filters, and the search is there on return.
    await page.goto(`${baseUrl}/library`);
    await second.waitFor();
    assert.equal(new URL(page.url()).search, '');
    await page.goto(`${baseUrl}/search`);
    await waitForQuery('?type=image&maxMb=10&from=2024-12-20&sort=size-desc');
    await page.locator('#library-clear-filters').click();
    await second.waitFor();
    await waitForQuery('?sort=size-desc');

    // With the Vault locked, the page says its files are missing.
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: false } }),
    );
    await page.reload();
    await page.getByText('The Vault is locked, so its files are left out.').waitFor();
    await chip('Vault').click();
    await page.getByRole('heading', { name: 'Vault locked' }).waitFor();
    await page.unroute('**/api/vault/status');

    // Selecting works on the results: move the file back.
    await page.goto(`${baseUrl}/search?in=vault`);
    await first.waitFor();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select first.jpg' }).check();
    await page.locator('#media-bulk-bar').getByRole('button', { name: 'Move to Library' }).click();
    await page.getByText('Returned 1 file to the Library.').waitFor();
  } finally {
    await context.close();
  }
}
module.exports = { runSearchPageScenarios };
