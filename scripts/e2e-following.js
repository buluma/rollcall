'use strict';
/* global localStorage, window */

const assert = require('assert');

async function runFollowingScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const requests = [];
    let locked = false;
    let failNext = false;
    await page.route('**/tiktok/following?*', (route) => {
      if (failNext) {
        failNext = false;
        return route.fulfill({ status: 503, json: { error: 'offline' } });
      }
      const url = new URL(route.request().url());
      const request = {
        mode: url.searchParams.get('mode'),
        count: url.searchParams.get('count'),
        username: url.searchParams.get('username'),
      };
      requests.push(request);
      const capped = request.username === 'capped';
      const multiPage = request.username !== 'another';
      const fetchedMore = multiPage && !capped && request.mode === 'refresh';
      return route.fulfill({
        json: {
          username: request.username || 'owner',
          ...(capped ? {} : { total: request.username === 'retained' ? 30 : multiPage ? 33 : 3 }),
          count: capped ? 500 : fetchedMore ? 62 : 30,
          cached: !fetchedMore,
          source: 'TikWM',
          observedAt: 1700000000000,
          refreshFailed: !multiPage && request.mode === 'refresh',
          events: [{ type: 'rename', from: 'oldbob', handle: 'bob', at: 1700000000000 }],
          hasMore: multiPage && !fetchedMore,
          complete: fetchedMore,
          users: [
            {
              uniqueId: 'alice',
              nickname: 'Alice',
              inLibrary: !locked,
              personId: locked ? null : 'person-1',
              personName: locked ? null : 'Alice Person',
            },
            { uniqueId: 'bob', nickname: 'Bob', inLibrary: false },
            ...(multiPage
              ? [
                  ...Array.from({ length: 28 }, (_, index) => ({
                    uniqueId: `library-${index}`,
                    inLibrary: true,
                  })),
                  { uniqueId: 'carol', inLibrary: false },
                  { uniqueId: 'dave', inLibrary: true },
                ]
              : []),
            ...(fetchedMore ? [{ uniqueId: 'eve', inLibrary: false }] : []),
          ],
        },
      });
    });
    await page.route('**/tiktok/download-profile', (route) =>
      route.fulfill({ json: { downloaded: 0, skipped: 1, failed: [] } }),
    );
    await page.goto(`${baseUrl}/?tab=following`);
    await page.waitForURL(/\/following$/);
    await page.getByRole('link', { name: 'Alice Person' }).waitFor();
    const status = page.locator('#following-status');
    await status.getByText(/30 matching · 30 loaded · 33 total/).waitFor();
    const filter = page.getByRole('combobox', { name: 'Filter loaded accounts' });
    assert.equal(await filter.count(), 1);
    assert.equal(await filter.inputValue(), 'all');
    assert.equal(
      await page.getByRole('link', { name: 'Alice Person' }).getAttribute('href'),
      '/person/person-1',
    );
    await filter.selectOption({ label: 'In library' });
    assert.equal(await page.getByRole('button', { name: 'Download profile' }).count(), 0);
    await filter.selectOption({ label: 'New' });
    await status.getByText(/1 matching · 30 loaded · 33 total/).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Alice Person' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Download profile' }).count(), 1);
    const loadMore = page.getByRole('button', { name: 'Load more', exact: true });
    const fetchMore = page.getByRole('button', { name: 'Fetch more from TikTok' });
    assert.equal(await fetchMore.count(), 0);
    await loadMore.click();
    await status.getByText(/2 matching · 32 loaded · 33 total/).waitFor();
    assert.deepStrictEqual(requests, [{ mode: 'saved', count: '30', username: null }]);
    assert.equal(await filter.inputValue(), 'new');
    assert.equal(await page.getByRole('button', { name: 'Download profile' }).count(), 2);
    assert.equal(await page.getByRole('link', { name: 'Alice Person' }).count(), 0);
    assert.equal(await loadMore.count(), 0);
    await page
      .locator('.following-card')
      .filter({ hasText: '@carol' })
      .getByRole('button', { name: 'Download profile' })
      .click();
    await page.getByText('Downloaded 0, skipped 1.').waitFor();
    await fetchMore.click();
    await status.getByText(/3 matching · 33 loaded · 33 total/).waitFor();
    await page.getByText(/Updated · TikWM.*Complete listing/).waitFor();
    assert.deepStrictEqual(requests[1], { mode: 'refresh', count: '62', username: 'owner' });
    assert.equal(await fetchMore.count(), 0);

    await page.locator('#following-username').fill('another');
    await page.getByRole('button', { name: 'Load following' }).click();
    await status.getByText(/@another · 1 matching · 2 loaded · 3 total/).waitFor();
    assert.deepStrictEqual(requests[2], { mode: 'saved', count: '30', username: 'another' });
    await page.getByText('Following history', { exact: true }).click();
    await page.getByText('@oldbob → @bob').waitFor();
    await page.getByRole('button', { name: 'Refresh following' }).click();
    await page.getByText(/Refresh failed/).waitFor();
    await page.getByText(/Saved · TikWM.*Partial listing/).waitFor();
    await status.getByText(/1 matching · 2 loaded · 3 total/).waitFor();
    assert.deepStrictEqual(requests[3], { mode: 'refresh', count: '30', username: 'another' });
    await filter.selectOption('library');
    await page.getByRole('link', { name: 'Alice Person' }).waitFor();
    locked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await page.getByText('No loaded accounts match this filter.').waitFor();
    await status.getByText(/0 matching · 2 loaded · 3 total/).waitFor();
    assert.deepStrictEqual(requests[4], { mode: 'saved', count: '30', username: 'another' });
    assert.equal(requests.length, 5);
    assert.equal(await page.getByRole('link', { name: 'Alice Person' }).count(), 0);
    assert.equal(
      await page.evaluate(() => localStorage.getItem('following-last-handle')),
      'another',
    );
    await filter.selectOption('all');
    await page.locator('#following-username').fill('capped');
    await page.getByRole('button', { name: 'Load following' }).click();
    await status.getByText(/@capped · 30 matching · 30 loaded · 28 in library/).waitFor();
    await loadMore.click();
    await status.getByText(/32 matching · 32 loaded · 29 in library/).waitFor();
    await page.getByText(/Saved · TikWM.*Partial listing/).waitFor();
    assert.equal(await fetchMore.count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Refresh following' }).isEnabled(), true);
    assert.deepStrictEqual(requests.slice(5), [{ mode: 'saved', count: '30', username: 'capped' }]);

    // Accounts kept from earlier lists can outnumber the provider's total, so
    // that total does not describe what is shown.
    await page.locator('#following-username').fill('retained');
    await page.getByRole('button', { name: 'Load following' }).click();
    await status.getByText(/@retained · 30 matching · 30 loaded · 28 in library/).waitFor();

    // A reload that fails once does not stop later changes from loading the list.
    failNext = true;
    const mediaChanged = () =>
      page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    await mediaChanged();
    await status.getByText('Load failed: offline').waitFor();
    await mediaChanged();
    await status.getByText(/@retained · 30 matching/).waitFor();

    await page.getByRole('link', { name: 'Profile backfills and monitoring' }).click();
    await page.waitForURL(/\/downloads\?tab=profiles$/);
    await page.getByLabel('Concurrent posts').fill('2');
    await page.getByLabel('Total KiB/s').fill('256');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await page.getByText('Saved.', { exact: true }).waitFor();
    await page.reload();
    await page.getByLabel('Concurrent posts').waitFor();
    assert.equal(await page.getByLabel('Concurrent posts').inputValue(), '2');
    assert.equal(await page.getByLabel('Total KiB/s').inputValue(), '256');
    // Keep subsequent scenarios on the fixture's default limits.
    await page.getByLabel('Concurrent posts').fill('1');
    await page.getByLabel('Total KiB/s').fill('0');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await page.getByText('Saved.', { exact: true }).waitFor();
  } finally {
    await context.close();
  }
}

module.exports = { runFollowingScenarios };
