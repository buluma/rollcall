'use strict';
/* global window */
const assert = require('node:assert/strict');

// Albums of picked files (RC-196): filling one from the selection bar, opening,
// renaming and deleting it, on the real server. Which files a locked Vault
// hides is covered by bun-tests/fileAlbums.test.js.
async function runFileAlbumScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    await signIn(context);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const card = (name) => page.locator(`.media-card[data-url="/media-files/${name}"]`);
    const select = async (...names) => {
      await page.locator('#media-select-toggle').click();
      for (const name of names) await card(name).locator('.media-thumb').click();
    };
    const dialog = page.getByRole('dialog', { name: /to an album$/ });
    const button = (name) => page.getByRole('button', { name, exact: true });
    const inDialog = (name) => dialog.getByRole('button', { name, exact: true });
    const toast = (text) => page.locator('.toast').getByText(text, { exact: true }).waitFor();
    const acceptNext = () => page.once('dialog', (confirm) => confirm.accept());

    // A new album, from the Library.
    await page.goto(`${baseUrl}/library`);
    await card('first.jpg').waitFor();
    await select('first.jpg');
    await button('Add to album').click();
    await dialog.getByText('Add 1 file to an album').waitFor();
    await dialog.getByLabel('New album name').fill('Trip');
    await inDialog('Add').click();
    await toast('Added 1 file to “Trip”.');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.locator('#media-bulk-bar').count(), 0);

    // The same album again, which is offered first, with a file it has already.
    await select('first.jpg', 'second.jpg');
    await button('Add to album').click();
    const trip = dialog.getByRole('option', { name: 'Trip' });
    await trip.waitFor({ state: 'attached' });
    assert.equal(await dialog.getByLabel('New album name').count(), 0);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.getByText('2 selected', { exact: true }).waitFor();
    await button('Add to album').click();
    await trip.waitFor({ state: 'attached' });
    await inDialog('Add').click();
    await toast('Added 1 file to “Trip” (1 already in it).');

    // A failure keeps the dialog and the selection, and makes no second album.
    await select('second.jpg');
    await button('Add to album').click();
    await trip.waitFor({ state: 'attached' });
    await dialog.getByRole('combobox').selectOption('');
    await dialog.getByLabel('New album name').fill('Second');
    await page.route('**/api/media/file-albums/*/files', (route) =>
      route.fulfill({ status: 500, json: { error: 'disk full' } }),
    );
    await inDialog('Add').click();
    await dialog.getByText('Could not add to the album: disk full').waitFor();
    await page.unroute('**/api/media/file-albums/*/files');
    await inDialog('Add').click();
    await toast('Added 1 file to “Second”.');

    // The Albums page lists both, also by search.
    await page.goto(`${baseUrl}/albums`);
    const albums = page.locator('#file-albums-grid a');
    await albums.filter({ hasText: 'Trip' }).getByText('2 files').waitFor();
    assert.equal(await albums.count(), 2);
    await albums.filter({ hasText: 'Trip' }).locator('img').waitFor();
    await page.locator('#album-search').fill('sec');
    await albums.filter({ hasText: 'Trip' }).waitFor({ state: 'detached' });
    await albums.filter({ hasText: 'Second' }).click();
    await page.getByRole('heading', { name: 'Second' }).waitFor();
    await card('second.jpg').waitFor();
    assert.equal(await page.locator('.media-card').count(), 1);

    // Renaming, then deleting, which leaves the file alone.
    await button('Rename').click();
    await page.getByLabel('Album name').fill('Other');
    await button('Save').click();
    await page.getByRole('heading', { name: 'Other' }).waitFor();
    assert.equal(await page.title(), 'Other · Rollcall');
    acceptNext();
    await button('Delete album').click();
    await page.waitForURL(`${baseUrl}/albums`);
    await albums.filter({ hasText: 'Trip' }).click();

    // Filters work inside an album, and the Library does not take them over.
    await card('first.jpg').waitFor();
    await button('Videos').click();
    await page.waitForURL((url) => url.search === '?type=video');
    await page.getByText('No matching media.', { exact: false }).waitFor();
    await page.goto(`${baseUrl}/library`);
    await card('first.jpg').waitFor();
    await page.goBack();
    await page.getByText('No matching media.', { exact: false }).waitFor();
    await button('All').click();

    // Taking a file out.
    await card('first.jpg').waitFor();
    await select('first.jpg');
    acceptNext();
    await button('Take out of album').click();
    await toast('Took 1 file out of this album.');
    await card('first.jpg').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.media-card').count(), 1);

    // Locking the Vault clears the page at once, as its files may be there.
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route('**/api/media/media-list?*', async (route) => {
      await held;
      await route.continue();
    });
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await card('second.jpg').waitFor({ state: 'detached' });
    release();
    await card('second.jpg').waitFor();
    await page.unroute('**/api/media/media-list?*');

    const address = page.url();
    acceptNext();
    await button('Delete album').click();
    await page.waitForURL(`${baseUrl}/albums`);
    await page.getByText('No albums yet.', { exact: true }).waitFor();
    await page.goto(address);
    await page.getByText('This album no longer exists.', { exact: false }).waitFor();

    await runWholeDay(page, baseUrl, { dialog, inDialog, button, toast });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

// A day that is not loaded completely goes to the album as a whole, in parts.
async function runWholeDay(page, baseUrl, { dialog, inDialog, button, toast }) {
  const files = Array.from({ length: 620 }, (_, i) => ({
    url: `/media-files/first.jpg?i=${i}`,
    type: 'image',
    createdAt: 1742040000,
  }));
  const date = new Date(files[0].createdAt * 1000);
  const day = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  await page.route('**/api/media/media-list?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get('offset'));
    return route.fulfill({
      json: {
        files: files.slice(offset, offset + Number(params.get('limit'))),
        total: files.length,
        typeCounts: { image: files.length, video: 0 },
        ...(params.has('timeZone') && { months: [], dayCounts: { [day]: files.length } }),
      },
    });
  });
  const sent = [];
  await page.route('**/api/media/file-albums', (route) =>
    route.fulfill({ json: { albums: [{ id: 'a', name: 'Big', count: 0, cover: null }] } }),
  );
  await page.route('**/api/media/file-albums/a/files', (route) => {
    const { urls } = route.request().postDataJSON();
    sent.push(urls);
    return route.fulfill({ json: { added: urls.length, already: 0, missing: 0 } });
  });
  await page.goto(`${baseUrl}/library`);
  await page.locator('.media-card').first().waitFor();
  await page.locator('#media-select-toggle').click();
  await page
    .getByRole('checkbox', { name: /^Select all of/ })
    .first()
    .click();
  await page.getByText('620 selected', { exact: true }).waitFor();
  await button('Add to album').click();
  await dialog.getByText('Add 620 files to an album').waitFor();
  await dialog.getByRole('option', { name: 'Big' }).waitFor({ state: 'attached' });
  await inDialog('Add').click();
  await toast('Added 620 files to “Big”.');
  assert.deepEqual(
    sent.map((urls) => urls.length),
    [500, 120],
  );
  assert.equal(new Set(sent.flat()).size, 620);
}

module.exports = { runFileAlbumScenarios };
