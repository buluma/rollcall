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
        posts.push({
          url: route.request().url(),
          body: route.request().postDataJSON(),
        });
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
    let pageLocked = false;
    await page.route('**/api/media/ocr-status', (route) =>
      route.fulfill(
        pageLocked
          ? { status: 403, json: { error: 'Unlock Vault first' } }
          : {
              json: {
                state: 'attention',
                partial: true,
                remaining: 2,
                setAside: 1,
                failed: 1,
              },
            },
      ),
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
    const heading = page.locator('header.workspace-heading');
    await heading.getByRole('heading', { name: 'Maintenance', level: 1 }).waitFor();
    await heading.getByRole('button', { name: 'Refresh status' }).waitFor();
    await heading.getByRole('link', { name: 'TikwmAPI dashboard' }).waitFor();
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
    assert.deepStrictEqual(posts[0].body, {
      previewDigest: 'preview',
      confirmLargeRepair: true,
    });
    await similarResult.waitFor();
    pageLocked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    assert.equal(await page.locator('.similar-shot-group').count(), 0);
    await page.getByText('Unlock Vault to see OCR status').waitFor();
    await page.getByText('Face indexing').waitFor();
    assert.equal(await page.getByText('Status unavailable: Unlock Vault').count(), 0);

    // A lock that lands while the first status load is still in flight must not leave the Jobs list empty.
    const lockedPage = await context.newPage();
    let releaseStatus;
    const statusGate = new Promise((resolve) => {
      releaseStatus = resolve;
    });
    let vaultLocked = false;
    await lockedPage.route('**/api/media/index-status', async (route) => {
      await statusGate;
      await route.fulfill({ json: { running: false } });
    });
    await lockedPage.route('**/api/media/ocr-status', async (route) => {
      await statusGate;
      await route.fulfill(
        vaultLocked
          ? { status: 403, json: { error: 'Unlock Vault first' } }
          : { json: { state: 'up-to-date' } },
      );
    });
    await lockedPage.goto(`${baseUrl}/maintenance`);
    await lockedPage.waitForFunction(
      () => window.document.querySelector('#maintenance-refresh-btn')?.disabled,
    );
    vaultLocked = true;
    await lockedPage.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    releaseStatus();
    const jobs = lockedPage.locator('#maintenance-jobs');
    await jobs.getByText('Face indexing').waitFor();
    await jobs.getByText('Unlock Vault to see OCR status').waitFor();
    assert.equal(await jobs.locator('.maintenance-error', { hasText: /unlock vault/i }).count(), 0);
  } finally {
    await context.close();
  }
}
module.exports = { runMaintenanceScenarios };
