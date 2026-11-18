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
    inboxResponse = { status: 403, json: { error: 'Vault locked' } };
    await page.getByRole('combobox', { name: 'Inbox media scope' }).selectOption('vaulted');
    await page.getByText('Vault locked. Unlock it from Vault, then return to Inbox.').waitFor();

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
