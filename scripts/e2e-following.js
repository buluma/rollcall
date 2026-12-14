'use strict';
/* global document, localStorage, window */

const assert = require('assert');

async function runFollowingScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const requests = [];
    let locked = false;
    await page.route('**/tiktok/following?*', (route) => {
      const url = new URL(route.request().url());
      requests.push({
        mode: url.searchParams.get('mode'),
        count: url.searchParams.get('count'),
        username: url.searchParams.get('username'),
      });
      return route.fulfill({
        json: {
          username: url.searchParams.get('username') || 'owner',
          total: 3,
          cached: true,
          source: 'TikWM',
          observedAt: 1700000000000,
          refreshFailed: requests.length === 4,
          events: [{ type: 'rename', from: 'oldbob', handle: 'bob', at: 1700000000000 }],
          hasMore: requests.length === 1,
          users: [
            {
              uniqueId: 'alice',
              nickname: 'Alice',
              inLibrary: !locked,
              personId: locked ? null : 'person-1',
              personName: locked ? null : 'Alice Person',
            },
            { uniqueId: 'bob', nickname: 'Bob', inLibrary: false },
            ...(url.searchParams.get('count') === '60'
              ? [{ uniqueId: 'carol', inLibrary: false }]
              : []),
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
    assert.equal(await page.getByRole('link', { name: 'Alice Person' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Download profile' }).count(), 1);
    await page.getByRole('button', { name: 'Load more' }).click();
    await page.waitForFunction(() => !document.querySelector('#following-more-btn'));
    assert.deepStrictEqual(
      requests.map((item) => item.count),
      ['30', '60'],
    );
    assert.equal(await filter.inputValue(), 'new');
    assert.equal(await page.getByRole('button', { name: 'Download profile' }).count(), 2);
    assert.equal(await page.getByRole('link', { name: 'Alice Person' }).count(), 0);
    await page
      .locator('.following-card')
      .filter({ hasText: '@carol' })
      .getByRole('button', { name: 'Download profile' })
      .click();
    await page.getByText('Downloaded 0, skipped 1.').waitFor();
    await page.locator('#following-username').fill('another');
    await page.getByRole('button', { name: 'Load following' }).click();
    await page
      .getByText('@another: loaded 2 of 3 followed accounts, 1 already in library.')
      .waitFor();
    assert.deepStrictEqual(
      requests.map((r) => r.mode),
      ['saved', 'refresh', 'saved'],
    );
    await page.getByText('Following history', { exact: true }).click();
    await page.getByText('@oldbob → @bob').waitFor();
    await page.getByRole('button', { name: 'Refresh following' }).click();
    await page.getByText(/Refresh failed/).waitFor();
    assert.equal(requests[3].mode, 'refresh');
    await filter.selectOption('library');
    await page.getByRole('link', { name: 'Alice Person' }).waitFor();
    locked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await page.getByText('No loaded accounts match this filter.').waitFor();
    assert.equal(requests[4].mode, 'saved');
    assert.equal(await page.getByRole('link', { name: 'Alice Person' }).count(), 0);
    assert.equal(
      await page.evaluate(() => localStorage.getItem('following-last-handle')),
      'another',
    );
    assert.equal(requests[2].count, '30');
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
