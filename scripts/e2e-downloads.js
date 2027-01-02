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
    let locked = false;
    let jobs = [];
    await page.route('**/api/vault/unlock', (route) => {
      locked = route.request().postDataJSON().password !== 'fixture-vault-password';
      return locked
        ? route.fulfill({ status: 401, json: { error: 'Incorrect Vault password' } })
        : route.fulfill({ json: { ok: true } });
    });
    await page.route('**/tiktok/downloads?*', (route) => {
      if (locked)
        return route.fulfill({ status: 403, json: { error: 'Unlock Vault to see downloads' } });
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
    const commands = [];
    await page.route('**/tiktok/download-monitor', (route) => {
      if (locked)
        return route.fulfill({ status: 403, json: { error: 'Unlock Vault to manage downloads' } });
      const command = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
      if (command) commands.push(command);
      if (command?.username === 'refused')
        return route.fulfill({ status: 429, json: { error: 'Rate limited' } });
      return route.fulfill({
        json: {
          monitors: [],
          jobs,
          maxLimit: 1000,
          blockedUntil: 0,
          limits: { kib: 0, concurrency: 1 },
        },
      });
    });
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
    const lockedHeading = page.getByRole('heading', { name: 'Vault locked' });
    const vaultPassword = page.getByLabel('Vault password');
    const unlock = async () => {
      await vaultPassword.fill('fixture-vault-password');
      await vaultPassword.press('Enter');
      await lockedHeading.waitFor({ state: 'detached' });
    };
    const alice = page.locator('main').getByText('@alice');
    locked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await lockedHeading.waitFor();
    assert.equal(await alice.count(), 0);
    await vaultPassword.fill('wrong');
    await vaultPassword.press('Enter');
    await page.getByRole('alert').getByText('Incorrect Vault password').waitFor();
    await unlock();
    await page.getByText('1 consecutive failure').waitFor();

    // RC-229: either tab opened while locked unlocks in place and stays open.
    const backfills = page.getByRole('heading', { name: 'Backfill a profile' });
    locked = true;
    await page.goto(`${baseUrl}/downloads`);
    await lockedHeading.waitFor();
    assert.equal(await alice.count(), 0);
    await unlock();
    await page.getByText('1 consecutive failure').waitFor();
    assert.equal(new URL(page.url()).search, '');

    locked = true;
    jobs = ['running', 'paused'].map((status) => ({
      id: status,
      username: `${status}.profile`,
      trigger: 'backfill',
      status,
      downloaded: 1,
      skipped: 0,
      total: 4,
      retryAt: 0,
    }));
    await page.goto(`${baseUrl}/downloads?tab=profiles`);
    await lockedHeading.waitFor();
    assert.equal(await page.locator('main').getByText('@running.profile').count(), 0);
    assert.equal(await backfills.count(), 0);
    // The list is asked for every 4 seconds, which must leave the form alone.
    await vaultPassword.fill('half typed');
    await page.waitForResponse('**/tiktok/download-monitor');
    assert.equal(await vaultPassword.inputValue(), 'half typed');
    await unlock();
    await backfills.waitFor();
    assert.equal(new URL(page.url()).search, '?tab=profiles');
    // Unfinished jobs and their controls come before the form for a new one.
    assert.deepEqual(
      await page
        .locator('main')
        .getByRole('button', { name: /^(Pause|Resume|Cancel|Queue backfill)$/ })
        .allTextContents(),
      ['Pause', 'Cancel', 'Resume', 'Cancel', 'Queue backfill'],
    );
    jobs = [];
    await page.goto(`${baseUrl}/downloads`);
    await page.getByText('1 consecutive failure').waitFor();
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

    // A queued backfill or monitor clears its form so the next one starts blank;
    // a refused one keeps what was typed so it can be retried.
    const backfillForm = page.locator('form', {
      has: page.getByRole('button', { name: 'Queue backfill' }),
    });
    const backfillName = backfillForm.getByLabel('TikTok username');
    const from = backfillForm.getByLabel('From');
    await backfillName.fill('refused');
    await page.getByRole('button', { name: 'Queue backfill' }).click();
    await page.getByText('Rate limited').waitFor();
    assert.equal(await backfillName.inputValue(), 'refused');
    // Both handle fields show their own "@", so a typed or pasted one is dropped.
    assert.equal(await backfillForm.getByText('@', { exact: true }).isVisible(), true);
    assert.equal(await backfillName.getAttribute('placeholder'), 'handle');
    await backfillName.fill('@whatever.kimmyy');
    assert.equal(await backfillName.inputValue(), 'whatever.kimmyy');
    await from.fill('2026-12-01');
    await page.getByRole('button', { name: 'Queue backfill' }).click();
    await page.getByText('Saved.').waitFor();
    assert.equal(await backfillName.inputValue(), '');
    assert.equal(await from.inputValue(), '');
    const monitorName = page.getByLabel('Profile to monitor');
    assert.equal(await monitorName.getAttribute('placeholder'), 'handle');
    await monitorName.fill('muthoni.eve');
    assert.equal(await monitorName.inputValue(), 'muthoni.eve');
    await page.getByRole('button', { name: 'Save schedule' }).click();
    await page.waitForFunction(() => !window.document.querySelector('main button:disabled'));
    assert.equal(await monitorName.inputValue(), '');
    assert.deepEqual(
      commands.map((command) => [command.action, command.username]),
      [
        ['backfill', 'refused'],
        ['backfill', 'whatever.kimmyy'],
        ['monitor', 'muthoni.eve'],
      ],
    );
  } finally {
    await context.close();
  }
}
module.exports = { runDownloadScenarios };
