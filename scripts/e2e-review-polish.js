'use strict';
/* global document, window, HTMLMediaElement */
const assert = require('assert');

// Sidebar indexing badge and status errors, Review's unknown-people empty
// state, count and rename keys, Inbox status copy, and Duplicates' hover
// previews, as the legacy pages had them.
async function runReviewPolishScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    // Record play() calls: the fixture has no playable video to watch.
    await page.addInitScript(() => {
      window.__plays = 0;
      HTMLMediaElement.prototype.play = function play() {
        window.__plays += 1;
        return Promise.resolve();
      };
    });

    // Sidebar: a running index shows its progress; a failed status check
    // keeps its reason.
    let indexStatus = {
      status: 200,
      json: {
        running: true,
        done: 3,
        total: 10,
        phase: 'detect',
        sidecar: 'ok',
        model: 'buffalo_l',
      },
    };
    await page.route('**/api/media/index-status', (route) => route.fulfill(indexStatus));
    await page.goto(`${baseUrl}/review?queue=unknown`);
    await page.locator('.sidebar-jobs').getByText('Indexing 3/10').waitFor();
    indexStatus = { status: 503, json: { error: 'index offline' } };
    await page.reload();
    await page.waitForFunction(() =>
      document.querySelector('.sidebar')?.textContent.includes('Status unavailable: index offline'),
    );
    assert.equal(await page.locator('.sidebar-jobs').count(), 0);

    const actions = [];
    const row = {
      personId: 'p',
      name: 'Ada',
      handle: '@old',
      mediaCount: 2,
      reason: 'missing_identity',
      error: 'secUid_not_found',
      lastCheck: '2026-12-01T12:00:00Z',
    };
    const rows = [row];
    await page.route('**/tiktok/profile-recovery', (route) => {
      if (route.request().method() === 'GET')
        return route.fulfill({
          json: { profiles: rows.filter((r) => !r.favorite && !r.dismissed && !r.gone) },
        });
      const body = route.request().postDataJSON();
      actions.push(body);
      const target = rows.find((r) => r.personId === body.personId);
      if (target.gone)
        return route.fulfill({ status: 404, json: { error: 'Profile unavailable for review' } });
      if (body.action === 'preview')
        return route.fulfill({
          json: { token: 'proof', handle: '@next', nickname: 'Ada', differentAccount: true },
        });
      if (body.action === 'relink') Object.assign(row, { handle: '@next', available: true });
      if (body.action === 'restore') row.favorite = true;
      if (body.action === 'dismiss') target.dismissed = true;
      return route.fulfill({ json: { ok: true } });
    });
    await page.getByRole('button', { name: 'Profile recovery' }).click();
    await page.getByText('TikTok page had no account identity').waitFor();
    await page.getByLabel('Replacement handle').fill('@next');
    await page.getByRole('button', { name: 'Preview replacement' }).click();
    const relink = page.getByRole('button', { name: 'Confirm relink' });
    await relink.waitFor();
    await page.getByText('This is a different TikTok account', { exact: false }).waitFor();
    assert.deepEqual(
      actions.map((a) => a.action),
      ['preview'],
    );
    await relink.click();
    await page.getByRole('button', { name: 'Restore monitoring' }).click();
    await page.getByText('No profiles need recovery.').waitFor();
    assert.equal(actions[1].confirm, true);
    assert.equal(actions[1].token, 'proof');
    assert.equal(actions[2].action, 'restore');

    // An action on a row that left the queue refreshes the list instead of clearing it.
    rows.push({ ...row, personId: 'q', name: 'Bea', handle: '@bea', favorite: false });
    row.favorite = false;
    await page.getByRole('button', { name: 'Refresh' }).click();
    const ada = page.locator('article').filter({ hasText: 'Ada' });
    const bea = page.locator('article').filter({ hasText: 'Bea' });
    await ada.waitFor();
    row.gone = true;
    await ada.getByRole('button', { name: 'Recheck' }).click();
    await page.getByRole('alert').getByText('Profile unavailable for review').waitFor();
    await bea.waitFor();
    assert.equal(await ada.count(), 0);
    await bea.getByRole('button', { name: 'Dismiss' }).click();
    await page.getByText('No profiles need recovery.').waitFor();
    assert.deepEqual(actions.at(-1), { personId: 'q', action: 'dismiss' });

    // Review: an empty filter offers the full queue, which shows its count.
    const unknown = { id: 'u1', name: 'Person 7', count: 2 };
    await page.route('**/api/media/persons?*', (route) => {
      const all = new URL(route.request().url()).searchParams.get('qualityReview') === 'all';
      return route.fulfill({
        json: all ? { persons: [unknown], total: 1 } : { persons: [], total: 0 },
      });
    });
    const renames = [];
    await page.route('**/api/media/persons/u1', (route) => {
      renames.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(`${baseUrl}/review?queue=unknown`);
    await page
      .getByText('Try All unknown people to see the full queue.', { exact: false })
      .waitFor();
    await page.getByRole('button', { name: 'Show all unknown people' }).click();
    await page.getByText('1 person to review').waitFor();

    // Rename: Enter saves, Escape abandons the draft.
    const rename = page.getByRole('textbox', { name: 'Name', exact: true });
    await rename.fill('Grace');
    await rename.press('Enter');
    for (let waited = 0; !renames.length && waited < 5000; waited += 100) {
      await page.waitForTimeout(100);
    }
    assert.deepEqual(renames, [{ name: 'Grace' }]);
    await rename.fill('Draft');
    await rename.press('Escape');
    assert.equal(await rename.inputValue(), '');
    assert.equal(renames.length, 1);

    // RC-151: mixed groups say why they are listed, and marking one reviewed
    // removes only that one.
    const face = (id) => ({ id, cropUrl: `/api/media/face/${id}.jpg` });
    const mixed = [
      {
        person: { id: 'smoke-person', name: 'Smoke', qualityReviewedAt: null },
        faces: 312,
        compared: 150,
        outside: 50,
        unclear: 12,
        main: { count: 100, examples: [face('m1'), face('m2')] },
        others: [
          { count: 28, example: face('o1') },
          { count: 1, example: face('o2') },
        ],
      },
      {
        person: { id: 'four', name: 'Four', qualityReviewedAt: null },
        faces: 4,
        compared: 4,
        outside: 3,
        unclear: 0,
        main: { count: 1, examples: [face('f1')] },
        others: ['f2', 'f3', 'f4'].map((id) => ({ count: 1, example: face(id) })),
      },
    ];
    let releaseMixed;
    const mixedGate = new Promise((resolve) => (releaseMixed = resolve));
    await page.route('**/api/media/mixed-groups?*', async (route) => {
      await mixedGate;
      const filter = new URL(route.request().url()).searchParams.get('qualityReview');
      const groups = mixed.filter(
        ({ person }) =>
          filter === 'all' || Boolean(person.qualityReviewedAt) === (filter === 'reviewed'),
      );
      return route.fulfill({ json: { groups, total: groups.length, offset: 0, limit: 60 } });
    });
    const marks = [];
    await page.route('**/api/media/persons/*/quality-review', (route) => {
      const id = new URL(route.request().url()).pathname.split('/').at(-2);
      const { reviewed } = route.request().postDataJSON();
      marks.push([id, reviewed]);
      mixed.find(({ person }) => person.id === id).person.qualityReviewedAt = reviewed ? 1 : null;
      return route.fulfill({ json: { success: true, reviewed } });
    });
    await page.goto(`${baseUrl}/review`);
    await page.getByRole('button', { name: 'Mixed groups', exact: true }).click();
    await page.waitForURL((url) => url.searchParams.get('queue') === 'mixed');
    await page.getByText('Comparing faces.', { exact: false }).waitFor();
    releaseMixed();
    await page.getByText('2 mixed groups').waitFor();
    const smoke = page.getByRole('article', { name: 'Smoke' });
    const four = page.getByRole('article', { name: 'Four' });
    await smoke
      .getByText(
        '50 of 150 compared faces do not look like the largest group. 12 of the others are unclear pictures: small, turned away or barely detected. Only the clearest 150 of 312 faces were compared.',
      )
      .waitFor();
    await smoke.getByText('Largest group · 100 faces').waitFor();
    await smoke.getByText('Others · 21 more not shown').waitFor();
    assert.deepEqual(await smoke.locator('figure').allTextContents(), ['28 faces', '']);
    await four
      .getByText('None of the 4 compared faces look alike. There are few faces to go by.')
      .waitFor();
    assert.equal(await four.locator('figure img').count(), 4);

    await four.getByRole('button', { name: 'Mark reviewed' }).click();
    await page.getByText('1 mixed group', { exact: true }).waitFor();
    assert.equal(await four.count(), 0);
    await page.getByRole('combobox', { name: 'Mixed group review status' }).selectOption('all');
    await four.getByRole('button', { name: 'Mark unreviewed' }).click();
    await four.getByRole('button', { name: 'Mark reviewed' }).waitFor();
    assert.deepEqual(marks, [
      ['four', true],
      ['four', false],
    ]);

    // Its link opens the person with their faces showing.
    await page.route(/\/api\/media\/persons\/smoke-person(\?|$)/, async (route) => {
      const response = await route.fetch();
      const person = await response.json();
      return route.fulfill({ json: { ...person, faces: [face('m1'), face('o1')] } });
    });
    await smoke.getByRole('link', { name: 'Review faces of Smoke' }).click();
    await page.getByRole('button', { name: 'Review faces (2)', expanded: true }).waitFor();
    await page.locator('.face-review-card').first().waitFor();
    await page.unroute('**/api/media/persons/*/quality-review');

    // RC-168: an empty queue says so only when everyone was compared.
    let capped = true;
    await page.route('**/api/media/duplicate-persons', (route) =>
      route.fulfill({ json: { suggestions: [], capped } }),
    );
    await page.goto(`${baseUrl}/review?queue=matches`);
    await page.getByText('There are too many people to compare them all here.').waitFor();
    assert.equal(await page.getByText('No possible matches need review.').count(), 0);
    capped = false;
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.getByText('No possible matches need review.').waitFor();
    await page.unroute('**/api/media/duplicate-persons');

    // Possible matches: a cancelled preview's late response must not rewrite
    // the newer preview, so Confirm merges exactly what the dialog shows.
    await page.route('**/api/media/duplicate-persons', (route) =>
      route.fulfill({
        json: {
          suggestions: [
            {
              personA: { id: 'pa', name: 'Alice', faceCount: 3 },
              personB: { id: 'pb', name: 'Bob', faceCount: 2 },
              confidence: 0.9,
            },
          ],
        },
      }),
    );
    // Each match shows faces for and against it, in the list and the preview.
    const crop = (id) => ({ id, cropUrl: `/api/media/face/${id}.jpg` });
    const sides = {
      pa: { matching: 2, compared: 3, unlike: [crop('a3')] },
      pb: { matching: 2, compared: 2, unlike: [] },
    };
    let compareStatus = 200;
    await page.route(/\/api\/media\/persons\/p[ab]\/compare\/p[ab]$/, (route) => {
      const [a, , b] = new URL(route.request().url()).pathname.split('/').slice(-3);
      return route.fulfill({
        status: compareStatus,
        json: {
          alike: [{ a: crop(`${a}1`), b: crop(`${b}1`) }],
          a: sides[a],
          b: sides[b],
        },
      });
    });
    const people = { pa: { id: 'pa', name: 'Alice' }, pb: { id: 'pb', name: 'Bob' } };
    const merges = [];
    let previewGets = 0;
    let staleFailure = false;
    let releaseStale;
    let staleGate = new Promise((resolve) => (releaseStale = resolve));
    await page.route(/\/api\/media\/persons\/p[ab](\?|$)/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/').pop();
      if (route.request().method() === 'PATCH') {
        merges.push({ id, body: route.request().postDataJSON() });
        return route.fulfill({ json: { ok: true } });
      }
      // The first preview's two lookups wait until the second preview shows.
      if (previewGets++ < 2) {
        await staleGate;
        if (staleFailure)
          return route.fulfill({ status: 500, json: { error: 'stale preview failed' } });
      }
      return route.fulfill({ json: { ...people[id], faces: [], total: 1 } });
    });
    const dialog = page.getByRole('dialog', { name: 'Preview person merge' });
    const confirm = dialog.getByRole('button', { name: 'Confirm merge' });
    const previewOutOfOrder = async () => {
      previewGets = 0;
      await page.getByRole('button', { name: 'Keep Alice' }).click();
      await dialog.getByText('Loading faces and merge impact…').waitFor();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('button', { name: 'Keep Bob' }).click();
      await dialog.getByRole('heading', { name: 'Keep: Bob' }).waitFor();
      releaseStale();
      // Let the stale responses land before checking nothing changed.
      for (let waited = 0; previewGets < 4 && waited < 5000; waited += 100) {
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(300);
    };
    compareStatus = 500;
    await page.goto(`${baseUrl}/review?queue=matches`);
    await page.getByText('Could not compare their faces.').waitFor();
    compareStatus = 200;
    await page.reload();
    await page.getByText('1 of 3 compared faces of Alice has no match').waitFor();
    await page.getByText('All 2 compared faces of Bob have a match').waitFor();
    const crops = (root) =>
      root
        .locator('.match-evidence img')
        .evaluateAll((images) => images.map((image) => image.getAttribute('src').split('/').pop()));
    assert.deepEqual(await crops(page), ['pa1.jpg', 'pb1.jpg', 'a3.jpg']);
    await previewOutOfOrder();
    await dialog.getByText('1 of 3 compared faces of Alice has no match').waitFor();
    assert.deepEqual(await crops(dialog), ['pb1.jpg', 'pa1.jpg', 'a3.jpg']);
    assert.deepEqual(await dialog.locator('h3').allTextContents(), [
      'Keep: Bob',
      'Merge into target: Alice',
    ]);
    await confirm.click();
    for (let waited = 0; !merges.length && waited < 5000; waited += 100) {
      await page.waitForTimeout(100);
    }
    assert.deepEqual(merges, [{ id: 'pa', body: { mergeInto: 'pb' } }]);

    // A stale preview failing after the newer one loaded must not surface.
    staleFailure = true;
    staleGate = new Promise((resolve) => (releaseStale = resolve));
    await page.getByRole('button', { name: 'Keep Alice' }).waitFor();
    await previewOutOfOrder();
    assert.equal(await dialog.getByRole('alert').count(), 0);
    assert.deepEqual(await dialog.locator('h3').allTextContents(), [
      'Keep: Bob',
      'Merge into target: Alice',
    ]);
    assert.equal(await confirm.isEnabled(), true);
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    // Inbox: say so when nothing is waiting, keep loading when favorites fail,
    // and explain a locked Vault.
    let inboxResponse = { json: { files: [], total: 0 } };
    await page.route('**/api/media/media-list?*', (route) =>
      new URL(route.request().url()).searchParams.has('inbox')
        ? route.fulfill(inboxResponse)
        : route.continue(),
    );
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ status: 500, json: { error: 'favorites store busy' } }),
    );
    await page.goto(`${baseUrl}/review?queue=inbox`);
    await page.getByText('No unreviewed arrivals in this scope.').waitFor();
    inboxResponse = {
      json: { files: [{ url: '/media-files/first.jpg', type: 'image' }], total: 1 },
    };
    await page.reload();
    await page.getByRole('button', { name: 'Open first.jpg' }).waitFor();
    await page.getByText('1 unreviewed arrival').waitFor();

    // RC-226: a locked Vault Inbox shows only the lock and a way to unlock it
    // here, which brings back the same scope and filter.
    const lockedInbox = { status: 403, json: { error: 'Vault locked' } };
    let unlockedInbox = {
      json: { files: [{ url: '/media-files/second.jpg', type: 'image' }], total: 1 },
    };
    await page.route('**/api/vault/unlock', (route) => {
      if (route.request().postDataJSON().password !== 'fixture-vault-password')
        return route.fulfill({ status: 401, json: { error: 'Incorrect Vault password' } });
      inboxResponse = unlockedInbox;
      return route.fulfill({ json: { ok: true } });
    });
    const scope = page.getByRole('combobox', { name: 'Inbox media scope' });
    const filter = page.getByRole('combobox', { name: 'Inbox review status' });
    const lockedHeading = page.getByRole('heading', { name: 'Vault locked' });
    const vaultPassword = page.getByLabel('Vault password');
    const vaultCard = page.getByRole('button', { name: 'Open second.jpg' });
    const onlyLocked = async () => {
      await lockedHeading.waitFor();
      assert.equal(await page.getByText(/^(\d+|No) (un)?(reviewed )?arrivals?\b/).count(), 0);
      assert.equal(await page.locator('.media-card').count(), 0);
      assert.equal(await page.getByRole('button', { name: /^Mark/ }).count(), 0);
      assert.equal(await scope.inputValue(), 'vaulted');
      assert.equal(await filter.inputValue(), 'all');
    };
    const unlock = async () => {
      await vaultPassword.fill('fixture-vault-password');
      const reload = page.waitForRequest((request) => request.url().includes('inbox='));
      await vaultPassword.press('Enter');
      const params = new URL((await reload).url()).searchParams;
      assert.deepEqual([params.get('vault'), params.get('inbox')], ['vaulted', 'all']);
      await lockedHeading.waitFor({ state: 'detached' });
    };
    await filter.selectOption('all');
    await page.getByText('1 arrival', { exact: true }).waitFor();
    inboxResponse = lockedInbox;
    await scope.selectOption('vaulted');
    await onlyLocked();
    await page.reload();
    await onlyLocked();
    await vaultPassword.fill('wrong');
    await vaultPassword.press('Enter');
    await page.getByRole('alert').getByText('Incorrect Vault password').waitFor();
    await unlock();
    await vaultCard.waitFor();
    await page.getByText('1 arrival', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/review');

    const lockVault = async () => {
      inboxResponse = lockedInbox;
      await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    };
    await lockVault();
    await onlyLocked();
    unlockedInbox = { json: { files: [], total: 0 } };
    await unlock();
    await page.getByText('No arrivals in this scope.').waitFor();

    // A Vault Inbox left behind does not stop another queue from reloading.
    await page.getByRole('button', { name: 'Mixed groups', exact: true }).click();
    await page.getByText('2 mixed groups').waitFor();
    const regrouped = page.waitForResponse('**/api/media/mixed-groups?*');
    await lockVault();
    await regrouped;
    await page.getByText('2 mixed groups').waitFor();
    assert.equal(await page.getByRole('alert').count(), 0);

    // Duplicates: hovering a video previews it.
    await page.route('**/api/media/duplicates/status', (route) =>
      route.fulfill({
        json: {
          state: 'complete',
          total: 2,
          scannedAt: 'fixture',
          groups: [
            {
              id: 'clips',
              files: [
                { url: '/media-files/a.mp4', type: 'video', matchType: 'exact', similarity: 100 },
                { url: '/media-files/b.mp4', type: 'video', matchType: 'exact', similarity: 100 },
              ],
            },
          ],
        },
      }),
    );
    await page.goto(`${baseUrl}/duplicates`);
    const clip = page.locator('.dup-group video').first();
    await clip.hover();
    await page.waitForFunction(() => window.__plays > 0);
  } finally {
    await context.close();
  }
}
module.exports = { runReviewPolishScenarios };
