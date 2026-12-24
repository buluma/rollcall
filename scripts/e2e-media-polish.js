'use strict';
/* global document */
const assert = require('assert');

// Library tag links, upload status and the Vault's recently-deleted list, as
// the legacy pages had them.
async function runMediaPolishScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const listRequests = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/api/media/media-list' && url.searchParams.get('limit') !== '1') {
        listRequests.push(url.searchParams);
      }
    });
    const lastList = () => listRequests.at(-1);
    const searchBox = page.getByRole('searchbox', { name: 'Search media' });
    const searchValue = () => document.getElementById('photo-search')?.value;

    // A tag link replaces a leftover search instead of silently combining
    // with it; the tag then stays in the URL as a filter (RC-84).
    await page.goto(`${baseUrl}/library`);
    await searchBox.fill('leftover');
    await page.waitForFunction(() => document.getElementById('photo-search')?.value === 'leftover');
    await page.waitForTimeout(500);
    await page.goto(`${baseUrl}/library?tag=${encodeURIComponent('#fixture')}`);
    await page.waitForURL(
      (url) =>
        url.pathname === '/library' &&
        url.searchParams.get('tag') === '#fixture' &&
        !url.searchParams.has('search'),
    );
    await page.waitForFunction(() => document.getElementById('photo-search')?.value === '');
    assert.equal(lastList().get('tag'), '#fixture');
    assert.equal(lastList().has('search'), false);

    // The same applies when already on the Library (the command palette's
    // tag jump navigates within the page).
    await page.route('**/api/media/tags', (route) =>
      route.fulfill({ json: { tags: [{ tag: '#palette', count: 1 }] } }),
    );
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [] } }),
    );
    await searchBox.fill('leftover');
    await page.waitForTimeout(500);
    // Ctrl+K opens the palette even while the search box has focus.
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('combobox', { name: 'Command palette search' });
    await palette.fill('palette');
    await page.getByRole('option', { name: /#palette/ }).waitFor();
    await palette.press('Enter');
    await page.waitForFunction(() => document.getElementById('photo-search')?.value === '');
    await page.waitForURL(
      (url) => url.pathname === '/library' && url.searchParams.get('tag') === '#palette',
    );
    for (let waited = 0; lastList().get('tag') !== '#palette' && waited < 5000; waited += 100) {
      await page.waitForTimeout(100);
    }
    assert.equal(lastList().get('tag'), '#palette');
    assert.equal(lastList().has('search'), false);
    assert.equal(await page.evaluate(searchValue), '');

    // Once cleared, a linked tag doesn't come back on reload.
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    for (let waited = 0; lastList().has('tag') && waited < 5000; waited += 100) {
      await page.waitForTimeout(100);
    }
    await page.waitForURL((url) => url.pathname === '/library' && !url.searchParams.has('tag'));
    await page.reload();
    await page.waitForLoadState('networkidle');
    assert.equal(lastList().has('tag'), false);

    // Upload status explains when face detection can't start yet.
    await page.route('**/api/media/upload', (route) => route.fulfill({ json: { total: 1 } }));
    await page.route('**/api/media/index-status', (route) =>
      route.fulfill({ json: { running: false, sidecar: 'unreachable' } }),
    );
    await page.getByRole('button', { name: 'Add media' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add media' });
    await dialog
      .getByLabel('Images and videos to upload')
      .setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('fixture') });
    await dialog.getByRole('button', { name: 'Upload files' }).click();
    await dialog
      .getByText(
        '1 file uploaded and saved to the Vault. Waiting for the face detection service.',
        {
          exact: false,
        },
      )
      .waitFor();
    await page.keyboard.press('Escape');

    // The Vault's recently-deleted list shows each file's size.
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: true } }),
    );
    // The fixture server has no Vault configured, so serve an empty one.
    await page.route('**/api/media/media-list?*', (route) =>
      new URL(route.request().url()).searchParams.get('vault') === 'vaulted'
        ? route.fulfill({ json: { files: [], total: 0, typeCounts: {} } })
        : route.continue(),
    );
    await page.route('**/api/media/vault/items?*', (route) =>
      route.fulfill({ json: { items: [{ id: 'v1', originalName: 'clip.mp4', size: 2048 }] } }),
    );
    await page.goto(`${baseUrl}/vault`);
    await page.getByText('Recently deleted', { exact: true }).click();
    await page.getByRole('button', { name: 'Show recently deleted' }).click();
    await page.getByText('clip.mp4 (2.0 KB)').waitFor();
  } finally {
    await context.close();
  }
}
module.exports = { runMediaPolishScenarios };
