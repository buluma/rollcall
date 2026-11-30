'use strict';
/* global document */
const assert = require('assert');

// A mutation that is still in flight must finish against the state it started
// from: closing or reopening the merge preview, or switching Review queues or
// filters, while the request runs must not drop its completion or redirect it.

function deferred() {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  return { gate, release };
}

async function runMergeDialogRaces(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const people = {
      p1: { id: 'p1', name: 'Alice', faces: [{ id: 'p1-f0', cropUrl: '/favicon.svg' }], total: 1 },
      p2: { id: 'p2', name: 'Bob', faces: [{ id: 'p2-f0', cropUrl: '/favicon.svg' }], total: 1 },
      p3: { id: 'p3', name: 'Carol', faces: [{ id: 'p3-f0', cropUrl: '/favicon.svg' }], total: 1 },
    };
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({
        json: { persons: Object.values(people).map(({ id, name }) => ({ id, name })) },
      }),
    );
    const merges = [];
    let patchGate = null;
    let patchSeen = null;
    // Holds the merge preview's lookups of one person while set.
    let previewGate = null;
    await page.route(/\/api\/media\/persons\/p\d(\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      const id = url.pathname.split('/').pop();
      if (route.request().method() === 'PATCH') {
        merges.push({ id, body: route.request().postDataJSON() });
        patchSeen?.release();
        if (patchGate) await patchGate.gate;
        return route.fulfill({ json: { ok: true } });
      }
      if (previewGate?.id === id && url.searchParams.get('limit') === '1') await previewGate.gate;
      return route.fulfill({ json: { ...people[id], files: [], tags: [] } });
    });

    const dialog = page.getByRole('dialog', { name: 'Preview person merge' });
    const mergeInput = page.getByRole('combobox', {
      name: 'Merge this person into another person',
    });
    const inputCleared = () =>
      page.waitForFunction(
        () =>
          document.querySelector('input[aria-label="Merge this person into another person"]')
            ?.value === '',
      );
    const startDelayedMerge = async () => {
      await page.goto(`${baseUrl}/person/p1`);
      await page.getByText('More actions').click();
      await mergeInput.fill('Bob');
      await mergeInput.press('Enter');
      await dialog.getByRole('heading', { name: 'Keep: Bob' }).waitFor();
      patchGate = deferred();
      patchSeen = deferred();
      await dialog.getByRole('button', { name: 'Confirm merge' }).click();
      await patchSeen.gate;
    };

    // Escape while the merge runs keeps the dialog open, and the merge still
    // completes by opening the person it merged into.
    await startDelayedMerge();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    assert.equal(await dialog.isVisible(), true, 'Escape must not close an in-flight merge');
    patchGate.release();
    await page.waitForURL((url) => url.pathname === '/person/p2', { timeout: 5000 });
    assert.deepEqual(merges, [{ id: 'p1', body: { mergeInto: 'p2' } }]);

    // Even if the dialog closes some other way and another preview opens
    // before the first merge returns, completion follows the first merge.
    merges.length = 0;
    await startDelayedMerge();
    await page.evaluate(() => document.querySelector('dialog.merge-preview').close());
    await dialog.waitFor({ state: 'hidden' });
    await inputCleared();
    await mergeInput.fill('Carol');
    await mergeInput.press('Enter');
    await dialog.getByRole('heading', { name: 'Keep: Carol' }).waitFor();
    patchGate.release();
    await page.waitForURL((url) => url.pathname === '/person/p2', { timeout: 5000 });
    await page.waitForTimeout(200);
    assert.equal(new URL(page.url()).pathname, '/person/p2');
    assert.deepEqual(merges, [{ id: 'p1', body: { mergeInto: 'p2' } }]);

    // A cancelled preview's late response must not replace the newer one, so
    // Confirm merges into the person the dialog shows.
    merges.length = 0;
    patchGate = null;
    previewGate = { id: 'p2', ...deferred() };
    await page.goto(`${baseUrl}/person/p1`);
    await page.getByText('More actions').click();
    await mergeInput.fill('Bob');
    await mergeInput.press('Enter');
    await dialog.getByText('Loading faces and merge impact…').waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await inputCleared();
    await mergeInput.fill('Carol');
    await mergeInput.press('Enter');
    await dialog.getByRole('heading', { name: 'Keep: Carol' }).waitFor();
    const staleLanded = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/media/persons/p2',
    );
    previewGate.release();
    await staleLanded;
    await page.waitForTimeout(200);
    assert.deepEqual(await dialog.locator('h3').allTextContents(), [
      'Keep: Carol',
      'Merge into target: Alice',
    ]);
    await dialog.getByRole('button', { name: 'Confirm merge' }).click();
    await page.waitForURL((url) => url.pathname === '/person/p3', { timeout: 5000 });
    assert.deepEqual(merges, [{ id: 'p1', body: { mergeInto: 'p3' } }]);
  } finally {
    await context.close();
  }
}

async function runReviewQueueRaces(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [] } }),
    );
    await page.route('**/api/media/persons?*', (route) =>
      route.fulfill({
        json: { persons: [{ id: 'u1', name: 'Person 7', count: 2 }], total: 1 },
      }),
    );
    const reviewGate = deferred();
    const reviewSeen = deferred();
    await page.route('**/api/media/persons/u1/quality-review', async (route) => {
      reviewSeen.release();
      await reviewGate.gate;
      return route.fulfill({ json: { ok: true } });
    });
    const inboxGate = deferred();
    const inboxSeen = deferred();
    await page.route('**/api/media/media-list?*', async (route) => {
      if (!new URL(route.request().url()).searchParams.has('inbox')) return route.continue();
      inboxSeen.release();
      await inboxGate.gate;
      return route.fulfill({
        json: { files: [{ url: '/media-files/arrival.jpg', type: 'image' }], total: 1 },
      });
    });
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: [] } }),
    );

    // Mark a person reviewed, switch to New media while that request runs, and
    // let it finish before the inbox responds: the inbox must still show.
    await page.goto(`${baseUrl}/review?queue=unknown`);
    await page.getByRole('button', { name: 'Mark reviewed' }).click();
    await reviewSeen.gate;
    await page.getByRole('button', { name: 'New media' }).click();
    await inboxSeen.gate;
    const reviewed = page.waitForResponse('**/api/media/persons/u1/quality-review');
    reviewGate.release();
    await reviewed;
    await page.waitForTimeout(300);
    inboxGate.release();
    await page.getByRole('button', { name: 'Open arrival.jpg' }).waitFor({ timeout: 5000 });
    await page.getByText('1 unreviewed arrival').waitFor();
  } finally {
    await context.close();
  }
}

// Review's bulk merge shares the person page's dialog: it waits out a slow
// merge, stops at the first failure and reports how far it got.
async function runReviewBulkMerge(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const people = {
      u1: { id: 'u1', name: 'Person 1', faces: [], total: 1 },
      u2: { id: 'u2', name: 'Person 2', faces: [], total: 1 },
      u3: { id: 'u3', name: 'Person 3', faces: [], total: 1 },
      b1: { id: 'b1', name: 'Bob', faces: [], total: 1 },
    };
    const merged = new Set();
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [{ id: 'b1', name: 'Bob' }] } }),
    );
    let listLoads = 0;
    await page.route('**/api/media/persons?*', (route) => {
      listLoads++;
      const persons = ['u1', 'u2', 'u3']
        .filter((id) => !merged.has(id))
        .map((id) => ({ id, name: people[id].name, count: 1 }));
      return route.fulfill({ json: { persons, total: persons.length } });
    });
    const merges = [];
    let failingId = null;
    let patchGate = null;
    let patchSeen = null;
    await page.route(/\/api\/media\/persons\/(u\d|b1)(\?|$)/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/').pop();
      if (route.request().method() !== 'PATCH') return route.fulfill({ json: people[id] });
      merges.push(id);
      patchSeen?.release();
      if (patchGate) {
        const gate = patchGate;
        patchGate = null;
        await gate.gate;
      }
      if (id === failingId)
        return route.fulfill({ status: 500, json: { error: 'merge store busy' } });
      merged.add(id);
      return route.fulfill({ json: { ok: true } });
    });

    const dialog = page.getByRole('dialog', { name: 'Preview person merge' });
    const target = page.getByRole('combobox', { name: 'Bulk merge target' });
    await page.goto(`${baseUrl}/review?queue=unknown`);
    await page.getByText('Person 3').waitFor();

    // A failed single merge changes nothing, so its error stays in the dialog.
    failingId = 'u1';
    await page.locator('#merge-u1').fill('Bob');
    await page
      .locator('.person-card', { hasText: 'Person 1' })
      .getByRole('button', { name: 'Preview', exact: true })
      .click();
    await dialog.getByRole('button', { name: 'Confirm merge' }).click();
    await dialog.getByRole('alert').getByText('merge store busy').waitFor();
    assert.equal(await dialog.isVisible(), true);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'hidden' });

    // Bulk: the first merge is slow, the second fails, the third never runs.
    merges.length = 0;
    failingId = 'u2';
    await page.getByLabel('Select displayed').check();
    await target.fill('Bob');
    await page.getByRole('button', { name: 'Merge selected' }).click();
    await dialog.getByRole('heading', { name: 'Merge into target: Person 3' }).waitFor();
    assert.deepEqual(await dialog.locator('h3').allTextContents(), [
      'Keep: Bob',
      'Merge into target: Person 1',
      'Merge into target: Person 2',
      'Merge into target: Person 3',
    ]);
    await dialog.getByText('3 source people will be removed.', { exact: false }).waitFor();
    const firstMerge = deferred();
    patchGate = firstMerge;
    patchSeen = deferred();
    await dialog.getByRole('button', { name: 'Confirm merge' }).click();
    await patchSeen.gate;
    await dialog.getByRole('button', { name: 'Merging…' }).waitFor();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    assert.equal(await dialog.isVisible(), true, 'Escape must not close an in-flight merge');
    const loadsBefore = listLoads;
    firstMerge.release();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('1 of 3 completed. merge store busy').waitFor();
    assert.deepEqual(merges, ['u1', 'u2']);
    assert.ok(listLoads > loadsBefore, 'the queue reloads after a partial merge');
    await page.locator('#merge-u2').waitFor();
    assert.equal(await page.locator('#merge-u1').count(), 0);
    assert.equal(await target.inputValue(), 'Bob');
  } finally {
    await context.close();
  }
}

// Deleting people binds its reload to the queue and filter it started from: a
// newer view is left alone, and returning to the original one shows the delete.
async function runReviewDeleteRaces(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    page.on('dialog', (prompt) => prompt.accept());
    const deleted = new Set();
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [] } }),
    );
    const listLoads = { unreviewed: 0, reviewed: 0 };
    await page.route('**/api/media/persons?*', (route) => {
      const filter = new URL(route.request().url()).searchParams.get('qualityReview');
      listLoads[filter] = (listLoads[filter] || 0) + 1;
      const persons =
        filter === 'reviewed'
          ? [{ id: 'r1', name: 'Reviewed 1', count: 1, qualityReviewedAt: 1 }]
          : ['u1', 'u2']
              .filter((id) => !deleted.has(id))
              .map((id) => ({ id, name: `Person ${id}`, count: 1 }));
      return route.fulfill({ json: { persons, total: persons.length } });
    });
    let matchLoads = 0;
    await page.route('**/api/media/duplicate-persons', (route) => {
      matchLoads++;
      return route.fulfill({ json: { suggestions: [] } });
    });
    let deleteGate = null;
    let deleteSeen = null;
    await page.route(/\/api\/media\/persons\/u\d$/, async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      deleteSeen.release();
      await deleteGate.gate;
      deleted.add(new URL(route.request().url()).pathname.split('/').pop());
      return route.fulfill({ json: { ok: true } });
    });
    const startDelete = async (name) => {
      deleteGate = deferred();
      deleteSeen = deferred();
      await page
        .locator('.person-card', { hasText: name })
        .getByRole('button', { name: 'Delete', exact: true })
        .click();
      await deleteSeen.gate;
    };
    const finishDelete = async (id) => {
      const done = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/api/media/persons/${id}` &&
          response.request().method() === 'DELETE',
      );
      deleteGate.release();
      await done;
      await page.waitForTimeout(300);
    };

    // Switching queue mid-delete keeps the newer queue as loaded.
    await page.goto(`${baseUrl}/review?queue=unknown`);
    await page.getByText('Person u1').waitFor();
    await startDelete('Person u1');
    await page.getByRole('button', { name: 'Possible matches' }).click();
    await page.getByText('No possible matches need review.').waitFor();
    const matchesBefore = matchLoads;
    await finishDelete('u1');
    assert.equal(matchLoads, matchesBefore, 'the delete must not reload Possible matches');
    await page.getByText('Deleted 1 people.').waitFor();
    await page.getByRole('button', { name: 'Unknown people' }).click();
    // The queue shows its previous list until the reload lands.
    await page.getByText('Person u1').waitFor({ state: 'detached', timeout: 5000 });
    await page.getByText('Person u2').waitFor();

    // Switching filter mid-delete keeps the newer filter as loaded.
    await startDelete('Person u2');
    await page
      .getByRole('combobox', { name: 'Unknown person review status' })
      .selectOption('reviewed');
    await page.getByText('Reviewed 1').waitFor();
    const reviewedBefore = listLoads.reviewed;
    const unreviewedBefore = listLoads.unreviewed;
    await finishDelete('u2');
    assert.equal(listLoads.reviewed, reviewedBefore, 'the delete must not reload the newer filter');
    assert.equal(listLoads.unreviewed, unreviewedBefore);
    await page.getByText('Reviewed 1').waitFor();
    await page
      .getByRole('combobox', { name: 'Unknown person review status' })
      .selectOption('unreviewed');
    await page.getByText('No people match this review filter.', { exact: false }).waitFor();
  } finally {
    await context.close();
  }
}

async function runMutationRaceScenarios(browser, signIn, baseUrl) {
  await runMergeDialogRaces(browser, signIn, baseUrl);
  await runReviewQueueRaces(browser, signIn, baseUrl);
  await runReviewBulkMerge(browser, signIn, baseUrl);
  await runReviewDeleteRaces(browser, signIn, baseUrl);
}
module.exports = { runMutationRaceScenarios };
