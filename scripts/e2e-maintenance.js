'use strict';
/* global window */
const assert = require('assert');

// Which photo of a similar-shots group to keep (RC-158): the suggestion, a tie,
// a failure, the user's own choice, and nothing left once the Vault locks.
async function checkKeeperSuggestions(context, baseUrl) {
  const page = await context.newPage();
  const urls = ['one', 'two', 'three'].map((name) => `/media-files/${name}.jpg`);
  const group = {
    files: [
      ...urls.map((url) => ({ url, type: 'image', distance: 0 })),
      { url: '/media-files/mirror.jpg', type: 'image', distance: 30, match: 'mirrored' },
      { url: '/media-files/clip.mp4', type: 'video', distance: 1 },
    ],
    keeper: { url: urls[0], added: 1 },
  };
  const answers = [
    { json: { state: 'comparing', done: 1, total: 3 } },
    { json: { state: 'recommended', url: urls[1], reason: 'The other 2 photos are blurred.' } },
    { json: { state: 'tie', tied: urls.slice(1), reason: 'The other photo is blurred.' } },
    { status: 503, json: { error: 'The photos could not be compared: timeout' } },
  ];
  const posts = [];
  await page.route('**/api/media/similar-shots**', (route) =>
    route.fulfill({ json: { state: 'complete', offset: 0, groupCount: 1, groups: [group] } }),
  );
  await page.route('**/api/media/similar-shots/compare', (route) => {
    assert.deepStrictEqual(route.request().postDataJSON(), { url: urls[0] });
    return route.fulfill(answers.shift());
  });
  await page.route('**/api/media/similar-shots/keeper', (route) => {
    const body = route.request().postDataJSON();
    posts.push(body);
    return route.fulfill({ json: { keeper: body.keep ? { url: body.url, added: 0 } : null } });
  });
  await page.goto(`${baseUrl}/maintenance`);
  await page
    .locator('summary')
    .filter({ hasText: /^Similar shots$/ })
    .click();
  const shots = page.locator('.similar-shot-group .shot');
  const status = page.locator('.similar-shot-group').getByRole('status');
  const suggest = page.getByRole('button', { name: 'Suggest which to keep' });
  await shots.nth(0).getByText('Your choice').waitFor();
  await status.getByText('1 photo has joined the group since.').waitFor();
  // Copies and videos can be opened, not kept.
  for (const [index, buttons] of [2, 2, 2, 1, 1].entries())
    assert.equal(await shots.nth(index).getByRole('button').count(), buttons);

  await suggest.click();
  await status.getByText('Suggested photo to keep: The other 2 photos are blurred.').waitFor();
  await shots.nth(1).getByText('Suggested', { exact: true }).waitFor();
  assert.equal(await shots.nth(0).getByText('Your choice').count(), 1, 'the choice still stands');

  await suggest.click();
  await status.getByText('2 photos are too close to call. The other photo is blurred.').waitFor();
  assert.equal(await page.getByText('Too close to call', { exact: true }).count(), 2);
  assert.equal(await page.getByText('Suggested', { exact: true }).count(), 0);

  await suggest.click();
  await status.getByText('The photos could not be compared: timeout').waitFor();
  assert.equal(await page.getByText('Too close to call', { exact: true }).count(), 0);

  await page.getByRole('button', { name: 'Keep three.jpg' }).click();
  await shots.nth(2).getByText('Your choice').waitFor();
  await page.getByRole('button', { name: 'Clear choice of three.jpg' }).click();
  await page.getByRole('button', { name: 'Keep three.jpg' }).waitFor();
  assert.equal(await page.getByText('Your choice').count(), 0);
  assert.deepStrictEqual(posts, [
    { url: urls[2], keep: true },
    { url: urls[2], keep: false },
  ]);

  // An answer that arrives after the Vault locked must not show.
  answers.push({ json: { state: 'comparing', done: 1, total: 3 } });
  await page.route(
    '**/api/media/similar-shots/compare',
    async (route) => {
      await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
      await route.fulfill(answers[0]);
    },
    { times: 1 },
  );
  await suggest.click();
  await page.locator('.similar-shot-group').waitFor({ state: 'detached' });
  await page.waitForTimeout(200);
  assert.equal(answers.length, 1, 'locking stops the comparison');
  assert.equal(await page.getByText(/Comparing photos/).count(), 0);
  await page.close();
}

async function runMaintenanceScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const posts = [];
    const mixed = {
      diskCount: 3,
      indexedCount: 2,
      missing: ['/media-files/missing.jpg'],
      unindexed: ['/media-files/a.jpg', '/media-files/b.jpg'],
      staleMetadata: ['one.jpg', 'two.jpg', 'three.jpg'],
      affectedPeople: [{ name: 'Alice', removed: true }],
      previewDigest: 'preview',
      largeRepair: true,
    };
    let report = { diskCount: 2, indexedCount: 2, missing: [], unindexed: [], staleMetadata: [] };
    await page.route('**/api/media/reconciliation**', async (route) => {
      if (route.request().method() === 'POST') {
        posts.push({
          url: route.request().url(),
          body: route.request().postDataJSON(),
        });
        return route.fulfill({ json: { total: report.unindexed.length } });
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
    const integrity = {
      schedule: { days: 0, verify: false, next: null },
      running: false,
      report: {
        completedAt: Date.now(),
        trigger: 'manual',
        total: 3,
        missing: ['private.jpg'],
        offline: [],
        unreadable: [],
        changed: ['edited.jpg'],
        empty: [],
        mismatch: [],
        unverified: 1,
        counts: {
          missing: 101,
          offline: 0,
          unreadable: 0,
          changed: 1,
          empty: 0,
          mismatch: 0,
          unverified: 1,
        },
      },
    };
    const portraitPosts = [];
    const portraits = {
      state: 'idle',
      running: false,
      done: 0,
      total: 2,
      pinned: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
    };
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [{ id: 'person_1', name: 'Parker' }] } }),
    );
    await page.route('**/api/media/portraits**', (route) => {
      if (route.request().url().endsWith('/start')) {
        portraitPosts.push(route.request().postDataJSON());
        Object.assign(portraits, { jobId: 'active', state: 'waiting', running: true });
      }
      if (route.request().url().endsWith('/cancel')) {
        assert.deepStrictEqual(route.request().postDataJSON(), { jobId: 'active' });
        Object.assign(portraits, { state: 'cancelled', running: false });
      }
      return route.fulfill({ json: portraits });
    });
    const integrityPosts = [];
    await page.route('**/api/media/integrity**', (route) => {
      const url = route.request().url();
      if (url.endsWith('/scan'))
        Object.assign(integrity, { running: true, phase: 'checking', done: 1, total: 3 });
      if (url.endsWith('/accept')) {
        integrityPosts.push(route.request().postDataJSON());
        integrity.report = {
          ...integrity.report,
          changed: [],
          counts: { ...integrity.report.counts, changed: 0 },
        };
      }
      return route.fulfill({ json: integrity });
    });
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
      route.fulfill({ json: { running: true, done: 3, total: 10, failed: 1 } }),
    );
    await page.route('**/tiktok/download-history', (route) =>
      route.fulfill({ json: { runs: [] } }),
    );
    await page.goto(`${baseUrl}/?tab=maintenance`);
    await page.waitForURL(/\/maintenance$/);
    const heading = page.locator('header.workspace-heading');
    await page.getByRole('heading', { name: 'Maintenance', level: 1 }).waitFor();
    await heading.getByRole('button', { name: 'Refresh status' }).waitFor();
    // RC-230: jobs come before every tool, so a running and a failed one show at
    // once; what only matters for the setup is folded away at the end.
    const jobList = page.getByRole('region', { name: 'Jobs', exact: true });
    const rows = jobList.locator('.duplicate-suggestion-row');
    const firstTool = page.locator('.maintenance-tools').first();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 720 });
      await jobList.getByText('Failed: sidecar down').waitFor();
      const running = jobList.getByText('Downloading: 3/10, 1 failed');
      await running.waitFor();
      for (const job of [jobList.getByText('Failed: sidecar down'), running]) {
        const { y, height } = await job.boundingBox();
        assert.ok(y + height <= 720, `jobs show without scrolling at ${width}px`);
        assert.ok(y + height <= (await firstTool.boundingBox()).y);
      }
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    assert.equal(await rows.count(), 5);
    const advanced = page.locator('summary').filter({ hasText: /^Advanced$/ });
    const dashboard = page.getByRole('link', { name: 'TikwmAPI dashboard' });
    const schedule = page.getByText('POST /tiktok/download-favorites');
    assert.equal(await dashboard.isVisible(), false);
    assert.equal(await schedule.isVisible(), false);
    await advanced.press('Enter');
    await dashboard.waitFor();
    await schedule.waitFor();
    await page.getByText('POST /tiktok/refresh-meta').waitFor();
    await advanced.press('Enter');
    await schedule.waitFor({ state: 'hidden' });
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
    await checkKeeperSuggestions(context, baseUrl);
    const inspect = page.getByRole('button', { name: 'Inspect library' });
    const actions = page.locator('#reconcile-repair, #reconcile-index');
    assert.equal(await actions.count(), 0);
    await inspect.click();
    await page.getByText('No discrepancies found.').waitFor();
    assert.equal(await actions.count(), 0);

    report = {
      ...mixed,
      diskCount: 0,
      unindexed: [],
      blockedReason: 'Library is empty; verify the media mount before repairing.',
    };
    await inspect.click();
    await page.getByText(report.blockedReason).waitFor();
    assert.equal(await actions.count(), 0);
    assert.equal(posts.length, 0);

    report = mixed;
    await inspect.click();
    const missing = page.getByRole('group', { name: 'Missing files', exact: true });
    const unindexed = page.getByRole('group', { name: 'Unindexed files', exact: true });
    await missing.getByText('Missing files: 1').waitFor();
    await unindexed.getByText('Unindexed files: 2').waitFor();
    await page.getByText('Metadata without a file (retained): 3').waitFor();
    await page.getByText('Affected people: 1').waitFor();
    const repair = missing.getByRole('button', { name: 'Repair missing references' });
    // Declining the second confirmation must leave the preview intact.
    page.once('dialog', (dialog) => {
      page.once('dialog', (warning) => void warning.dismiss());
      void dialog.accept();
    });
    await repair.click();
    assert.equal(posts.length, 0);
    let confirmations = 0;
    page.on('dialog', (dialog) => {
      confirmations++;
      void dialog.accept();
    });
    await repair.click();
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
    await unindexed.getByRole('button', { name: 'Index unindexed files' }).click();
    await page.getByText(/Queued 2 unindexed files/).waitFor();
    assert.match(posts[1].url, /reconciliation\/index-unindexed$/);
    assert.equal(await actions.count(), 0);
    await similarResult.waitFor();
    const lockVault = () =>
      page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    const results = page.locator('#reconcile-report');
    const panel = page.getByRole('region', { name: 'People portraits' });
    const start = panel.getByRole('button', { name: 'Regenerate portraits' });
    await start.click();
    await panel.getByText('Waiting for face indexing', { exact: false }).waitFor();
    await panel.getByRole('button', { name: 'Cancel refresh' }).click();
    await panel.getByText('Cancelled', { exact: false }).waitFor();
    await panel.getByLabel('Portrait scope').selectOption('one');
    await panel.getByLabel('Choose a person').first().fill('Parker');
    await page.getByRole('option', { name: /Parker/ }).click();
    await start.click();
    await panel.getByRole('progressbar').waitFor();
    Object.assign(portraits, { state: 'complete', running: false, done: 1, total: 1, updated: 1 });
    await panel.getByText('1 updated', { exact: false }).waitFor();
    assert.deepStrictEqual(portraitPosts, [{ all: true }, { personId: 'person_1' }]);
    const checks = page.getByRole('region', { name: 'Media integrity' });
    await checks.getByText('Missing originals (101)').click();
    await checks.getByText('private.jpg').waitFor();
    await checks.getByText('Showing the first 1 of 101 entries.').waitFor();
    await checks.getByText('Unverified (1)').waitFor();
    await checks.getByText('Metadata changed (1)').waitFor();
    await checks.getByRole('button', { name: 'Accept current versions' }).click();
    await checks.getByText('Metadata changed (1)').waitFor({ state: 'detached' });
    assert.deepStrictEqual(integrityPosts, [{ completedAt: integrity.report.completedAt }]);
    assert.equal(await checks.getByRole('button', { name: 'Accept current versions' }).count(), 0);
    await checks.getByRole('button', { name: 'Preview reconciliation' }).click();
    await actions.first().waitFor();
    assert.equal(posts.length, 2);
    await checks.getByRole('button', { name: 'Check now' }).click();
    await checks.getByText('Checked 1 of 3 files').waitFor();
    pageLocked = true;
    await lockVault();
    await checks.getByText('Unlock Vault to see integrity checks.').waitFor();
    await panel.getByText('Unlock Vault to regenerate portraits.').waitFor();
    assert.equal(await panel.getByRole('progressbar').count(), 0);
    assert.equal(await checks.getByText('private.jpg').count(), 0);
    assert.equal(await checks.getByText('Checked 1 of 3 files').count(), 0);
    assert.equal(await page.locator('.similar-shot-group').count(), 0);
    await page.getByText('Unlock Vault to see OCR status').waitFor();
    await page.getByText('Face indexing', { exact: true }).waitFor();
    assert.equal(await page.getByText('Status unavailable: Unlock Vault').count(), 0);

    assert.equal((await results.textContent()).trim(), '', 'lock clears queued file counts');

    // Lock with a filename visible and other sensitive details still collapsed.
    pageLocked = false;
    await inspect.click();
    await missing.getByText('Missing files: 1').click();
    await missing.getByText('/media-files/missing.jpg').waitFor();
    await lockVault();
    assert.equal((await results.textContent()).trim(), '', 'lock clears the entire preview');
    assert.equal(await actions.count(), 0);

    // Deliver the lock between each request and its response.
    async function lockDuringRequest(path, button, json) {
      await page.route(
        `**/api/media/reconciliation${path}`,
        async (route) => {
          await lockVault();
          await route.fulfill({ json });
        },
        { times: 1 },
      );
      await button.click();
      await page.locator('#reconcile-inspect:enabled').waitFor();
      assert.equal(
        (await results.textContent()).trim(),
        '',
        `stale response from reconciliation${path}`,
      );
      assert.equal(await actions.count(), 0);
    }

    await lockDuringRequest('', inspect, mixed);
    await inspect.click();
    await lockDuringRequest('/repair', repair, {});
    await inspect.click();
    await lockDuringRequest(
      '/index-unindexed',
      unindexed.getByRole('button', { name: 'Index unindexed files' }),
      { total: 2 },
    );
    await inspect.click();
    await repair.waitFor();

    // Folders with no media stay out of the repair until a confirmed preview includes them.
    const removed = { folder: '/media-files/old', count: 2 };
    report = { ...mixed, largeRepair: false, removedFolders: [removed] };
    await inspect.click();
    const folders = page.getByRole('group', { name: 'Folders with no media' });
    await folders.getByText('Folders with no media: 1').click();
    await folders.getByText('/media-files/old: 2 index references').waitFor();
    await folders.getByText(/Repair skips references in these folders/).waitFor();
    const reconciliationUrls = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/media/reconciliation'))
        reconciliationUrls.push(request.url());
    });
    report = {
      ...report,
      missing: [...mixed.missing, '/media-files/old/a.jpg', '/media-files/old/b.jpg'],
      includeRemovedFolders: true,
      previewDigest: 'with-removed',
    };
    await folders.getByRole('button', { name: 'Include removed folders' }).click();
    await missing.getByText('Missing files: 3').waitFor();
    await folders.getByText(/Missing files include references in these folders/).waitFor();
    assert.match(reconciliationUrls.at(-1), /\?includeRemovedFolders=true$/);
    assert.equal(await folders.getByRole('button', { name: 'Include removed folders' }).count(), 0);
    const repairCount = posts.length;
    await repair.click();
    await page.locator('#reconcile-inspect:enabled').waitFor();
    assert.deepStrictEqual(posts[repairCount].body, {
      previewDigest: 'with-removed',
      confirmLargeRepair: false,
      includeRemovedFolders: true,
    });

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
    // The list keeps its place while it loads, so the tools below do not jump.
    assert.equal(await lockedPage.locator('#maintenance-jobs').getByText('Checking…').count(), 5);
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
