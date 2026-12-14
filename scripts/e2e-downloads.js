'use strict';
/* global window */
const assert = require('node:assert/strict');

async function runDownloadScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const retries = [];
    const importJobId = 'run-1234';
    const username = 'alice';
    const startedAt = '2026-12-11T11:00:00Z';
    await page.route('**/tiktok/downloads?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      return route.fulfill({
        json: {
          runs: [{ importJobId, startedAt, username, failed: 1 }],
          profiles: [{ username, lastSuccessAt: null, consecutiveFailures: 1 }],
          rows:
            params.get('outcome') === 'skipped'
              ? []
              : [
                  {
                    importJobId,
                    username,
                    id: 'post',
                    videoId: '123',
                    startedAt,
                    outcome: 'failed',
                    error: 'download_failed',
                    previous: [],
                  },
                ],
        },
      });
    });
    await page.route('**/tiktok/downloads/retry', (route) => {
      retries.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/tiktok/download-monitor', (route) =>
      route.fulfill({
        json: {
          monitors: [],
          jobs: [],
          maxLimit: 1000,
          blockedUntil: 0,
          limits: { kib: 0, concurrency: 1 },
        },
      }),
    );
    await page.goto(baseUrl);
    await page.locator('#sidebar a[href="/downloads"]').click();
    await page.getByRole('heading', { name: 'Downloads' }).waitFor();
    await page.getByRole('button', { name: 'History', pressed: true }).waitFor();
    await page.getByText('1 consecutive failure').waitFor();
    await page.getByLabel('Outcome').selectOption('skipped');
    await page.getByText('No matching downloads.').waitFor();
    await page.getByLabel('Outcome').selectOption('failed');
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await page.getByRole('button', { name: 'Run run-1234' }).click();
    await page.getByRole('button', { name: /Retry all failures/ }).click();
    await page.waitForFunction(() => !window.document.querySelector('main button:disabled'));
    assert.deepEqual(retries, [{ run: importJobId, id: 'post' }, { run: importJobId }]);
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await page.getByText('Unlock Vault to see downloads.').waitFor();
    assert.equal(await page.locator('main').getByText('@alice').count(), 0);

    const backfills = page.getByRole('heading', { name: 'Backfill a profile' });
    await page.getByRole('button', { name: 'Backfills & monitoring' }).click();
    await backfills.waitFor();
    assert.equal(new URL(page.url()).search, '?tab=profiles');
    await page.getByRole('button', { name: 'History' }).click();
    await page.getByRole('button', { name: 'Refresh' }).waitFor();
    assert.equal(await backfills.count(), 0);
    assert.equal(new URL(page.url()).search, '');
    // The old standalone page now redirects to its tab so bookmarks keep working.
    await page.goto(new URL('/downloads/monitor', baseUrl).href);
    await backfills.waitFor();
    assert.equal(
      new URL(page.url()).pathname + new URL(page.url()).search,
      '/downloads?tab=profiles',
    );
  } finally {
    await context.close();
  }
}
module.exports = { runDownloadScenarios };
