'use strict';
/* global window */
const assert = require('assert');

const PREVIEW =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

// RC-169: the Vault trash is one click from the top of the Vault, restores and
// deletes the chosen files, and shows nothing once the Vault is locked. It also
// filters by size and makes photo sets of the videos there.
async function runVaultTrashScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const day = 24 * 60 * 60;
    const deletedAt = Date.parse('2026-12-20T12:00:00Z') / 1000;
    const trashed = (id, name, size, available = true) => ({
      id,
      name,
      type: 'image',
      size,
      deletedAt,
      expiresAt: deletedAt + 7 * day,
      available,
    });
    let items = [
      trashed('v1', 'one.jpg', 2048),
      trashed('v2', 'two.jpg', 1024),
      trashed('v3', 'three.jpg', 1024),
      trashed('v4', 'gone.jpg', 4096, false),
    ];
    let locked = false;
    let autoDelete = false;
    let photos = 0;
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: !locked } }),
    );
    await page.route('**/api/media/media-list?*', (route) =>
      new URL(route.request().url()).searchParams.get('vault') === 'vaulted'
        ? route.fulfill({
            json: {
              files: [{ url: '/media-files/first.jpg', type: 'image', vaultId: 'v9' }],
              total: 1,
              typeCounts: {},
            },
          })
        : route.continue(),
    );
    const size = () => items.reduce((sum, item) => sum + (item.available ? item.size : 0), 0);
    await page.route(/\/api\/media\/vault\/trash(\?.*)?$/, (route) => {
      if (locked) return route.fulfill({ status: 403, json: { error: 'Vault locked' } });
      const summary = { total: items.length, size: size(), keepDays: 7, autoDelete, photos };
      const all = !route.request().url().includes('summary');
      return route.fulfill({ json: all ? { items, ...summary } : summary });
    });
    await page.route('**/api/media/vault/trash/*/thumb', (route) =>
      route.request().url().includes('v2')
        ? route.fulfill({ status: 404, json: { error: 'no picture' } })
        : route.fulfill({ path: 'web/static/favicon.svg', contentType: 'image/svg+xml' }),
    );
    const requests = [];
    await page.route(/\/api\/media\/vault\/trash\/(restore|delete)$/, (route) => {
      const action = route.request().url().split('/').pop();
      const { ids } = route.request().postDataJSON();
      requests.push([action, ids]);
      const failed = ids
        .filter((id) => action === 'restore' && id === 'v2')
        .map((id) => ({ id, error: 'a file with this vault name already exists' }));
      const done = ids.filter((id) => !failed.some((item) => item.id === id));
      items = items.filter(({ id }) => !done.includes(id));
      return route.fulfill({ json: { done, failed } });
    });
    await page.route('**/api/media/media', (route) =>
      route.request().method() === 'DELETE'
        ? route.fulfill({ json: { success: true, trashed: 1 } })
        : route.continue(),
    );
    // The photo set the server holds, as { id, url, name, state, photos }.
    let set = null;
    const setRequests = [];
    await page.route('**/api/media/photo-sets**', (route) => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const base = { done: 1, total: 4, error: null };
      if (pathname.endsWith('/current')) {
        const { photos: found, ...rest } = set || {};
        const sets = set && !locked ? [{ ...base, ...rest, photoCount: found.length }] : [];
        return route.fulfill({ json: { sets } });
      }
      if (request.method() === 'GET') {
        const held = set?.url === searchParams.get('url') ? { ...base, ...set } : null;
        return route.fulfill({ json: { set: held } });
      }
      const body = request.postDataJSON();
      setRequests.push([request.method(), pathname, body]);
      if (pathname.endsWith('/save')) {
        set = null;
        const urls = body.photos.map((index) => ({ url: `/media-files/${index}.jpg` }));
        return route.fulfill({ status: 201, json: { saved: urls, vaulted: true } });
      }
      set = { id: 'set-1', url: body.url, name: 'big.mp4', state: 'running', photos: [] };
      return route.fulfill({ status: 202, json: { set: { ...base, ...set } } });
    });
    const questions = [];
    let accept = true;
    page.on('dialog', (dialog) => {
      questions.push(dialog.message());
      return accept ? dialog.accept() : dialog.dismiss();
    });

    // Deleting a Vault file says where it went and links there.
    await page.goto(`${baseUrl}/vault`);
    const link = page.getByRole('link', { name: 'Trash (4)' });
    await link.waitFor();
    assert.equal(await link.locator('.count-badge').innerText(), '4');
    const middle = async (locator) => {
      const { y, height } = await locator.boundingBox();
      return y + height / 2;
    };
    assert.ok(
      Math.abs(
        (await middle(link)) - (await middle(page.locator('summary', { hasText: 'Filters' }))),
      ) <= 1,
      'the button should share the row with Filters',
    );
    assert.equal(await page.getByText('Recently deleted').count(), 0);
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await page
      .getByRole('button', { name: /^Delete/ })
      .first()
      .click();
    await page.getByText('The Vault file went to the trash.').waitFor();
    assert.equal(
      questions.pop(),
      'Delete "first.jpg"? It goes to the Vault trash and can be restored.',
    );
    await page.getByRole('link', { name: 'Open trash' }).click();
    await page.waitForURL((url) => url.pathname === '/vault/trash');
    assert.equal(await page.getByText('The Vault file went to the trash.').count(), 0);
    await page.locator('.sidebar-item[href="/vault"][aria-current="page"]').waitFor();

    await page.getByText('4 files · 4.0 KB').waitFor();
    await page.getByText('can be restored for 7 days', { exact: false }).waitFor();
    await page.getByText('Rollcall does not do that by itself', { exact: false }).waitFor();
    assert.equal(await page.getByText('photos from it', { exact: false }).count(), 0);
    assert.equal(await page.getByText('here by itself', { exact: false }).count(), 0);
    const card = (name) =>
      page.locator('.trash-grid li').filter({ has: page.getByText(name, { exact: true }) });
    await card('one.jpg').getByText('Kept until', { exact: false }).waitFor();
    assert.match(await card('one.jpg').innerText(), /2\.0 KB[^]*Deleted .*20.*[^]*Kept until .*27/);
    assert.equal(await card('one.jpg').locator('img').count(), 1);
    await card('two.jpg').getByText('No picture').waitFor();
    await card('gone.jpg').getByText('Its recovery copy is missing', { exact: false }).waitFor();
    // Nothing to restore, but its record can still be removed.
    assert.deepEqual(await card('gone.jpg').getByRole('button').allInnerTexts(), [
      'Delete permanently',
    ]);

    // Restoring: one that fails stays, says why, and stays selected.
    await page.getByRole('checkbox', { name: 'Select one.jpg' }).check();
    await page.getByRole('checkbox', { name: 'Select two.jpg' }).check();
    await page.getByRole('checkbox', { name: 'Select gone.jpg' }).check();
    await page.getByText('3 of 4 files selected').waitFor();
    await page.getByRole('button', { name: 'Restore selected' }).click();
    await page.getByText('Restored 1 file to the Vault.', { exact: false }).waitFor();
    await page.getByText('two.jpg: a file with this vault name already exists').waitFor();
    assert.deepEqual(requests.pop(), ['restore', ['v1', 'v2']]);
    assert.equal(await card('one.jpg').count(), 0);
    assert.equal(await page.getByRole('checkbox', { name: 'Select two.jpg' }).isChecked(), true);

    // Deleting for good asks first, and saying no sends nothing.
    accept = false;
    const remove = page.getByRole('button', { name: 'Delete selected for good' });
    await remove.click();
    assert.equal(questions.pop(), 'Delete 2 files (1.0 KB) for good? This cannot be undone.');
    assert.equal(requests.length, 0);
    accept = true;
    await remove.click();
    await page.getByText('Deleted 2 files for good.').waitFor();
    assert.deepEqual(requests.pop(), ['delete', ['v2', 'v4']]);
    await page.getByText('1 file · 1.0 KB').waitFor();

    // One file can be deleted from its own card, and the rest all at once.
    items = [trashed('v5', 'five.jpg', 1024), trashed('v6', 'six.jpg', 2048), ...items];
    await page.reload();
    await page.getByText('3 files · 4.0 KB').waitFor();
    await page.getByRole('button', { name: 'Delete five.jpg permanently' }).click();
    await page.getByText('Deleted 1 file for good.').waitFor();
    assert.equal(questions.pop(), 'Delete "five.jpg" (1.0 KB) for good? This cannot be undone.');
    assert.deepEqual(requests.pop(), ['delete', ['v5']]);
    accept = false;
    const empty = page.getByRole('button', { name: 'Empty trash' });
    await empty.click();
    assert.equal(
      questions.pop(),
      'Empty the trash? This deletes 2 files (3.0 KB) for good and cannot be undone.',
    );
    assert.equal(requests.length, 0);
    accept = true;
    await empty.click();
    await page.getByText('The trash is empty.').waitFor();
    assert.deepEqual(requests.pop(), ['delete', ['v6', 'v3']]);
    assert.equal(await empty.count(), 0);
    // One that Rollcall removed by itself says why, and until what time it is kept.
    items = [
      trashed('v3', 'three.jpg', 1024),
      {
        ...trashed('v7', 'recording.mp4', 2048),
        type: 'video',
        expiresAt: deletedAt + day,
        reason: 'recordings',
        copy: 'waiting',
      },
    ];
    autoDelete = true;
    photos = 6;
    await page.reload();
    await page.getByText('Rollcall deletes them for good within', { exact: false }).waitFor();
    await page.getByText('saves up to 6 photos from it to the Vault', { exact: false }).waitFor();
    await page.getByText('three.jpg').waitFor();
    await page.getByText('Rollcall moved 1 file here by itself', { exact: false }).waitFor();
    assert.match(
      await card('recording.mp4').innerText(),
      /Removed by Rollcall to free up space .*20.*[^]*Kept until .*21.*\d:\d\d[^]*Stays until Telegram has a copy/,
    );
    assert.match(
      await card('three.jpg').innerText(),
      /^Deleted .*20.*\n+Kept until \D*27\D*2026$/m,
    );

    // Only what has the chosen size shows, and only that can be selected.
    const mb = 1024 * 1024;
    items = [
      { ...trashed('v8', 'big.mp4', 200 * mb), type: 'video' },
      { ...trashed('v9', 'small.mp4', 3 * mb), type: 'video' },
      trashed('v3', 'three.jpg', mb),
      { ...trashed('v10', 'lost.mp4', 300 * mb, false), type: 'video' },
    ];
    await page.reload();
    await page.getByText(/^4 files · 204/).waitFor();
    const selectAll = page.getByRole('checkbox', { name: 'Select all' });
    await selectAll.check();
    await page.getByText('4 of 4 files selected').waitFor();
    const smallest = page.getByRole('spinbutton', { name: 'Smallest size in MB' });
    await smallest.fill('100');
    await smallest.press('Enter');
    await page.getByText('2 of 2 files selected').waitFor();
    assert.deepEqual(await page.locator('.trash-grid strong').allInnerTexts(), [
      'big.mp4',
      'lost.mp4',
    ]);
    // It would delete what does not show as well.
    assert.equal(await empty.count(), 0);
    await smallest.fill('');
    await smallest.press('Enter');
    await page.getByText('2 of 4 files selected').waitFor();
    await smallest.fill('5000');
    await smallest.press('Enter');
    await page.getByText('No files in the trash have this size.').waitFor();
    await page.getByText(/^0 of 4 files/).waitFor();
    assert.equal(await selectAll.isDisabled(), true);
    await page
      .getByRole('group', { name: 'File size' })
      .getByRole('button', { name: 'Any size' })
      .click();
    await empty.waitFor();

    // Photos of a video can be picked and saved while it is in the trash.
    assert.equal(
      await card('three.jpg')
        .getByRole('button', { name: /^Photo set/ })
        .count(),
      0,
    );
    assert.equal(
      await card('lost.mp4')
        .getByRole('button', { name: /^Photo set/ })
        .count(),
      0,
    );
    await page.getByRole('button', { name: 'Photo set of big.mp4' }).click();
    const sheet = page.getByRole('dialog', { name: 'big.mp4' });
    await sheet.getByRole('progressbar', { name: 'Photo set progress' }).waitFor();
    assert.deepEqual(setRequests.pop(), [
      'POST',
      '/api/media/photo-sets',
      { url: '/api/media/vault/trash/v8' },
    ]);
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    set = { ...set, state: 'ready', photos: [1, 2, 3].map((sec) => ({ sec, preview: PREVIEW })) };

    // The sidebar leads back to it from any page, and nothing starts over.
    await page.goto(`${baseUrl}/library`);
    const row = page.getByRole('button', { name: '3 photos to review: big.mp4' });
    assert.equal(await row.locator('img').getAttribute('src'), '/api/media/vault/trash/v8/thumb');
    await row.click();
    await sheet.getByRole('img', { name: 'Photo at 0:02' }).waitFor();
    await page.waitForURL(`${baseUrl}/vault/trash`);
    assert.equal(setRequests.length, 0);
    await sheet.getByRole('button', { name: 'Close photo set' }).click();
    await card('big.mp4').getByRole('img', { name: '3 photos to review' }).waitFor();

    // Deleting the video now would lose them, so the question says so.
    accept = false;
    await page.getByRole('button', { name: 'Delete big.mp4 permanently' }).click();
    assert.match(questions.pop(), /Photos of 1 video are waiting for your review and will be lost/);
    await page.getByRole('button', { name: 'Delete small.mp4 permanently' }).click();
    assert.doesNotMatch(questions.pop(), /waiting for your review/);
    // Restoring it would lose them too; other files are restored without a question.
    await page.getByRole('button', { name: 'Restore big.mp4' }).click();
    assert.equal(
      questions.pop(),
      'Restore "big.mp4"? Photos of 1 video are waiting for your review and will be lost.',
    );
    await page.getByRole('checkbox', { name: 'Select big.mp4' }).check();
    await page.getByRole('checkbox', { name: 'Select small.mp4' }).check();
    await page.getByRole('button', { name: 'Restore selected' }).click();
    assert.match(questions.pop(), /^Restore 2 files\? Photos of 1 video are waiting/);
    assert.equal(requests.length, 0);
    const asked = questions.length;
    await page.getByRole('button', { name: 'Restore small.mp4' }).click();
    await page.getByText('Restored 1 file to the Vault.', { exact: false }).waitFor();
    assert.deepEqual(requests.pop(), ['restore', ['v9']]);
    assert.equal(questions.length, asked);

    await page.getByRole('button', { name: 'Photo set of big.mp4' }).click();
    await sheet.getByRole('checkbox', { name: 'Keep the photo at 0:02' }).uncheck();
    await sheet.getByRole('button', { name: 'Save 2 photos' }).click();
    await sheet.getByText('Saved 2 photos to the Vault.').waitFor();
    assert.deepEqual(setRequests, [
      ['POST', '/api/media/photo-sets/set-1/save', { photos: [0, 2] }],
    ]);

    // A video that went to the trash after this page was loaded is found as well.
    await sheet.getByRole('button', { name: 'Close photo set' }).click();
    items = [{ ...trashed('v11', 'late.mp4', mb), type: 'video' }, ...items];
    set = {
      id: 'set-2',
      url: '/api/media/vault/trash/v11',
      name: 'late.mp4',
      state: 'ready',
      photos: [{ sec: 1, preview: PREVIEW }],
    };
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    assert.equal(await card('late.mp4').count(), 0);
    await page.getByRole('button', { name: '1 photo to review: late.mp4' }).click();
    const late = page.getByRole('dialog', { name: 'late.mp4' });
    await late.getByRole('img', { name: 'Photo at 0:01' }).waitFor();
    await late.getByRole('button', { name: 'Close photo set' }).click();
    // One that has left the trash meanwhile is not.
    set = { ...set, id: 'set-3', url: '/api/media/vault/trash/v12', name: 'left.mp4' };
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    await page.getByRole('button', { name: '1 photo to review: left.mp4' }).click();
    await page.getByText('That video is no longer in the trash.').waitFor();
    assert.equal(await page.getByRole('dialog', { name: 'left.mp4' }).count(), 0);

    // Locking in another part of the app clears the page at once.
    locked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await page.getByText('The Vault is locked.', { exact: false }).waitFor();
    assert.equal(await page.getByText('three.jpg').count(), 0);
    assert.equal(await page.getByText('big.mp4').count(), 0);
    assert.equal(await page.getByText('recording', { exact: false }).count(), 0);
    assert.equal(await sheet.count(), 0);
    await page.reload();
    await page.getByText('The Vault is locked.', { exact: false }).waitFor();
    assert.equal(await page.locator('.trash-grid').count(), 0);
  } finally {
    await context.close();
  }
}
module.exports = { runVaultTrashScenarios };
