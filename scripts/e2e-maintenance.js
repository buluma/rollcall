'use strict';
/* global window */
const assert = require('assert');

async function runMaintenanceScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const posts = [];
    const report = {
      diskCount: 2,
      indexedCount: 2,
      missing: ['/media-files/missing.jpg'],
      unindexed: ['/media-files/new.jpg'],
      staleMetadata: [],
      affectedPeople: [{ name: 'Alice', removed: true }],
      previewDigest: 'preview',
      largeRepair: true,
    };
    await page.route('**/api/media/reconciliation**', async (route) => {
      if (route.request().method() === 'POST') {
        posts.push({ url: route.request().url(), body: route.request().postDataJSON() });
        return route.fulfill({ json: { total: 1 } });
      }
      return route.fulfill({ json: report });
    });
    await page.route('**/api/media/operation-history', (route) =>
      route.fulfill({ status: 403, json: { error: 'Unlock Vault first' } }),
    );
    await page.route('**/api/media/similar-shots**', (route) =>
      route.fulfill({
        json: {
          state: 'complete',
          offset: 0,
          groupCount: 1,
          groups: [{ files: [{ url: '/media-files/example.jpg', distance: 0 }] }],
        },
      }),
    );
    await page.route('**/api/media/index-status', (route) =>
      route.fulfill({ json: { error: 'sidecar down' } }),
    );
    await page.route('**/api/media/ocr-status', (route) =>
      route.fulfill({
        json: { state: 'attention', partial: true, remaining: 2, setAside: 1, failed: 1 },
      }),
    );
    await page.route('**/api/media/duplicates/status', (route) =>
      route.fulfill({ status: 500, json: { error: 'unavailable' } }),
    );
    await page.route('**/tiktok/download-profile/status', (route) =>
      route.fulfill({ json: { running: false } }),
    );
    await page.route('**/tiktok/download-history', (route) =>
      route.fulfill({ json: { runs: [] } }),
    );
    await page.goto(`${baseUrl}/?tab=maintenance`);
    await page.waitForURL(/\/maintenance$/);
    await page.getByText('Failed: sidecar down').waitFor();
    await page
      .getByText('Needs attention · Partial media scan · 2 queued, 1 set aside, 1 failed')
      .waitFor();
    await page.getByText('Status unavailable: unavailable').waitFor();
    const recentOperations = page.locator('summary').filter({ hasText: /^Recent operations$/ });
    const similarShots = page.locator('summary').filter({ hasText: /^Similar shots$/ });
    const historyLocked = page.getByText(
      'Locked: results can include Vault items. Unlock the Vault to see them.',
    );
    const similarResult = page.locator('.similar-shot-group button');
    await historyLocked.waitFor({ state: 'attached' });
    await similarResult.waitFor({ state: 'attached' });
    assert.equal(await historyLocked.isVisible(), false);
    assert.equal(await similarResult.isVisible(), false);
    await recentOperations.press('Enter');
    await historyLocked.waitFor();
    assert.equal(await similarResult.isVisible(), false);
    await similarShots.click();
    await similarResult.waitFor();
    assert.equal(await historyLocked.isVisible(), true);
    await recentOperations.click();
    await historyLocked.waitFor({ state: 'hidden' });
    await similarShots.click();
    await similarResult.waitFor({ state: 'hidden' });
    await similarShots.click();
    await page.getByRole('button', { name: 'Inspect library' }).click();
    await page.getByText('Affected people: 1').waitFor();
    let confirmations = 0;
    page.on('dialog', (dialog) => {
      confirmations++;
      void dialog.accept();
    });
    await page.getByRole('button', { name: 'Repair missing references' }).click();
    await page.waitForFunction(
      () =>
        window.document.querySelector('#reconcile-repair') &&
        !window.document.querySelector('#reconcile-repair').disabled,
    );
    assert.equal(confirmations, 2);
    assert.deepStrictEqual(posts[0].body, { previewDigest: 'preview', confirmLargeRepair: true });
    await similarResult.waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    assert.equal(await page.locator('.similar-shot-group').count(), 0);
    await page.getByText('Unlock Vault to see OCR status').waitFor();
  } finally {
    await context.close();
  }
}
module.exports = { runMaintenanceScenarios };
