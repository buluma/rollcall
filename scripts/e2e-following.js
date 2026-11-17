'use strict';
/* global document, localStorage */

const assert = require('assert');

async function runFollowingScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const requests = [];
    await page.route('**/tiktok/following?*', (route) => {
      const url = new URL(route.request().url());
      requests.push({
        count: url.searchParams.get('count'),
        username: url.searchParams.get('username'),
      });
      return route.fulfill({
        json: {
          username: url.searchParams.get('username') || 'owner',
          total: 2,
          hasMore: requests.length === 1,
          users: [
            {
              uniqueId: 'alice',
              nickname: 'Alice',
              inLibrary: true,
              personId: 'person-1',
              personName: 'Alice Person',
            },
            { uniqueId: 'bob', nickname: 'Bob', inLibrary: false },
          ],
        },
      });
    });
    await page.route('**/tiktok/download-profile', (route) =>
      route.fulfill({ json: { downloaded: 0, skipped: 1, failed: [] } }),
    );
    await page.goto(`${baseUrl}/?tab=following`);
    await page.waitForURL(/\/following$/);
    await page
      .getByText('@owner: showing 2 of 2 followed accounts, 1 already in library.')
      .waitFor();
    assert.equal(
      await page.getByRole('link', { name: 'Alice Person' }).getAttribute('href'),
      '/person/person-1',
    );
    await page.getByRole('button', { name: 'Load more' }).click();
    await page.waitForFunction(() => !document.querySelector('#following-more-btn'));
    assert.deepStrictEqual(
      requests.map((item) => item.count),
      ['30', '60'],
    );
    await page.getByRole('button', { name: 'Download profile' }).click();
    await page.getByText('Downloaded 0, skipped 1.').waitFor();
    await page.locator('#following-username').fill('another');
    await page.getByRole('button', { name: 'Load following' }).click();
    await page
      .getByText('@another: showing 2 of 2 followed accounts, 1 already in library.')
      .waitFor();
    assert.equal(
      await page.evaluate(() => localStorage.getItem('following-last-handle')),
      'another',
    );
    assert.equal(requests[2].count, '30');
  } finally {
    await context.close();
  }
}

module.exports = { runFollowingScenarios };
