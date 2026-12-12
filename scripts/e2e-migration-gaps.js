'use strict';
/* global window */
const assert = require('assert');
async function runMigrationGapScenarios(browser, signIn, baseUrl, webUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const faces = [
      { id: 'face-1', cropUrl: '/face-1.jpg', pinned: true, isCover: false },
      { id: 'face-2', cropUrl: '/face-2.jpg' },
    ];
    let personLoads = 0;
    await page.route('**/api/media/persons/p1?*', (route) => {
      personLoads++;
      return route.fulfill({
        json: { id: 'p1', name: 'Alice', faces, files: [], total: 0, tags: [] },
      });
    });
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({
        json: {
          persons: [
            { id: 'p1', name: 'Alice' },
            { id: 'p2', name: 'Bob' },
          ],
        },
      }),
    );
    await page.goto(`${baseUrl}/person/p1`);
    await page.getByRole('button', { name: 'Review faces (2)' }).click();
    await page.keyboard.press('j');
    assert.equal(
      await page
        .locator('.face-review-card')
        .nth(1)
        .evaluate((node) => node === node.ownerDocument.activeElement),
      true,
    );
    await page.keyboard.press('x');
    await page.getByText('1 face(s) selected').waitFor();
    await page.keyboard.press('m');
    assert.equal(
      await page
        .locator('.face-move-input')
        .nth(1)
        .evaluate((node) => node === node.ownerDocument.activeElement),
      true,
    );
    await page.locator('.face-review-card').nth(1).focus();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByText('1 face(s) selected').count(), 0);
    await page.route('**/api/media/faces/face-1', (route) => {
      assert.equal(route.request().method(), 'PATCH');
      const update = route.request().postDataJSON();
      if (update.setCover) faces[0].isCover = true;
      if (update.unpin) faces[0].pinned = false;
      return route.fulfill({ json: { ok: true } });
    });
    const firstFace = page.locator('.face-review-card').first();
    await firstFace.getByRole('button', { name: '☆ Set as cover' }).click();
    await firstFace.getByRole('button', { name: '★ Cover' }).waitFor();
    await firstFace.getByRole('button', { name: 'Unpin' }).click();
    await firstFace.getByRole('button', { name: 'Unpin' }).waitFor({ state: 'detached' });
    const before = personLoads;
    const refreshed = page.waitForResponse((response) =>
      response.url().includes('/api/media/persons/p1?'),
    );
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    await refreshed;
    assert.ok(personLoads > before);
    await page.goto(`${baseUrl}/index.html?tab=photos&addMedia=1`);
    await page.waitForURL(/\/library/);
    await page.getByRole('dialog', { name: 'Add media' }).waitFor();
    await page.waitForURL((url) => !url.searchParams.has('addMedia'));
    assert.equal(new URL(page.url()).searchParams.has('addMedia'), false);
    await runPersonBatchDeletePartialFailure(context, baseUrl);
    await runLibraryLoadErrors(context, baseUrl);
    await runPeopleActionError(context, baseUrl, webUrl);
  } finally {
    await context.close();
  }
}

// DELETE /api/media/batch reports per-file results, not a failedUrls list;
// a file that failed to delete must stay selected and be reported.
async function runPersonBatchDeletePartialFailure(context, baseUrl) {
  const page = await context.newPage();
  const files = [
    { url: '/media-files/kept.jpg', type: 'image' },
    { url: '/media-files/gone.jpg', type: 'image' },
  ];
  await page.route('**/api/media/persons/p1?*', (route) =>
    route.fulfill({
      json: { id: 'p1', name: 'Alice', faces: [], files, total: files.length, tags: [] },
    }),
  );
  let confirmText = '';
  page.on('dialog', (dialog) => {
    confirmText = dialog.message();
    return dialog.accept();
  });
  await page.route('**/api/media/batch', (route) =>
    route.fulfill({
      json: {
        ok: true,
        results: [
          { url: '/media-files/gone.jpg', ok: true },
          { url: '/media-files/kept.jpg', ok: false, error: 'busy' },
        ],
      },
    }),
  );
  await page.goto(`${baseUrl}/person/p1`);
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.locator('#person-select-all').click();
  await page.getByText('2 selected').waitFor();
  await page.locator('.bulk-bar').getByRole('button', { name: 'Delete' }).click();
  await page
    .getByRole('alert')
    .getByText('1 file(s) could not be deleted and remain selected.')
    .waitFor();
  await page.getByText('1 selected').waitFor();
  assert.match(confirmText, /^Delete 2 selected file\(s\)/);
  await page.close();
}

// A failed load must read as an error, not as an empty Library, and a failed
// Vault status check must not be mistaken for a locked Vault.
async function runLibraryLoadErrors(context, baseUrl) {
  const page = await context.newPage();
  await page.route('**/api/media/media-list?*', (route) =>
    route.fulfill({ status: 500, json: { error: 'media disk offline' } }),
  );
  await page.goto(`${baseUrl}/library`);
  await page.getByRole('alert').getByText('Could not load media: media disk offline').waitFor();
  assert.equal(await page.getByText('Your library is empty.', { exact: false }).count(), 0);
  await page.unroute('**/api/media/media-list?*');
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.locator('#media-grid').waitFor();

  await page.route('**/api/vault/status', (route) =>
    route.fulfill({ status: 500, json: { error: 'vault store unavailable' } }),
  );
  await page.goto(`${baseUrl}/vault`);
  await page
    .getByRole('alert')
    .getByText('Could not load media: vault store unavailable')
    .waitFor();
  assert.equal(await page.locator('#vault-locked-panel').count(), 0);
  await page.close();
}

// A failed card action is reported as a toast; the People grid stays usable.
async function runPeopleActionError(context, baseUrl, webUrl) {
  const page = await context.newPage();
  // The smoke proxy still serves the legacy People page at "/"; fetch the
  // SvelteKit document directly so its assets and API calls share the origin.
  await page.route(`${baseUrl}/`, async (route) =>
    route.fulfill({ response: await route.fetch({ url: `${webUrl}/` }) }),
  );
  await page.route('**/api/media/persons/p1', (route) =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 500, json: { error: 'store is read-only' } })
      : route.continue(),
  );
  await page.goto(`${baseUrl}/`);
  await page.getByRole('button', { name: 'Favorite Smoke Person' }).click();
  await page.getByText('Could not update favorite: store is read-only').waitFor();
  assert.equal(await page.getByText('Could not load people', { exact: false }).count(), 0);
  assert.ok((await page.locator('.persons-grid .person-card').count()) > 0);
  await page.close();
}
module.exports = { runMigrationGapScenarios };
