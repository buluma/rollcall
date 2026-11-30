'use strict';
/* global document */
const assert = require('assert');

// A mutation that is still in flight must finish against the state it started
// from: closing or reopening the merge preview, or switching Review queues,
// while the request runs must not drop its completion or redirect it.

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
    await page.route(/\/api\/media\/persons\/p\d(\?|$)/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/').pop();
      if (route.request().method() === 'PATCH') {
        merges.push({ id, body: route.request().postDataJSON() });
        patchSeen?.release();
        if (patchGate) await patchGate.gate;
        return route.fulfill({ json: { ok: true } });
      }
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

async function runMutationRaceScenarios(browser, signIn, baseUrl) {
  await runMergeDialogRaces(browser, signIn, baseUrl);
  await runReviewQueueRaces(browser, signIn, baseUrl);
}
module.exports = { runMutationRaceScenarios };
