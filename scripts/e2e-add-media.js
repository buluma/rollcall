'use strict';
const assert = require('assert');

async function runAddMediaScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    let uploaded = 0;
    let uploadResult = { total: 1 };
    await page.route('**/api/media/upload', (route) => {
      uploaded++;
      return route.fulfill({ json: uploadResult });
    });
    await page.route('**/api/media/index-status', (route) =>
      route.fulfill({ json: { running: false, sidecar: 'ok' } }),
    );
    await page.goto(`${baseUrl}/maintenance`);
    const add = page.getByRole('button', { name: 'Add media' });
    await add.click();
    const dialog = page.getByRole('dialog', { name: 'Add media' });
    await dialog.waitFor();
    assert.equal(new URL(page.url()).pathname, '/maintenance');
    await dialog.getByText('They will be saved to the Vault and indexed').waitFor();
    await dialog
      .getByLabel('Images and videos to upload')
      .setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('fixture') });
    await dialog.getByRole('button', { name: 'Upload files' }).click();
    await dialog
      .getByText('1 file uploaded and saved to the Vault. Queued for face detection.')
      .waitFor();
    assert.equal(uploaded, 1);
    // A Library file leaves the Library when a copy of it is uploaded, so the dialog says so.
    const uploadAgain = async (result, message) => {
      uploadResult = result;
      await dialog.getByLabel('Images and videos to upload').setInputFiles({
        name: 'photo.jpg',
        mimeType: 'image/jpeg',
        buffer: Buffer.from('fixture'),
      });
      await dialog.getByRole('button', { name: 'Upload files' }).click();
      await dialog.getByText(message, { exact: true }).waitFor();
    };
    const moved = { duplicate: true, movedFromLibrary: true };
    await uploadAgain(
      { total: 1, uploaded: [moved] },
      '1 file was already in the Library and moved to the Vault.',
    );
    await uploadAgain(
      { total: 3, uploaded: [moved, {}, moved] },
      '1 file uploaded and saved to the Vault. 2 files were already in the Library and moved to the Vault. Queued for face detection.',
    );
    // A locked Vault hides the upload straight away, so the dialog says how to see it.
    let sidecar = 'ok';
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: false } }),
    );
    await page.route('**/api/media/index-status', (route) =>
      route.fulfill({ json: { running: false, sidecar } }),
    );
    await uploadAgain(
      { total: 1, uploaded: [moved] },
      '1 file was already in the Library and moved to the Vault. Unlock the Vault to see it.',
    );
    await uploadAgain(
      { total: 2, uploaded: [{}, {}] },
      '2 files uploaded and saved to the Vault. Unlock the Vault to see them. Queued for face detection.',
    );
    sidecar = 'unreachable';
    await uploadAgain(
      { total: 1, uploaded: [{}] },
      '1 file uploaded and saved to the Vault. Unlock the Vault to see it. Waiting for the face detection service.',
    );
    await page.unroute('**/api/vault/status');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await add.evaluate((node) => node === node.ownerDocument.activeElement), true);
    assert.equal(new URL(page.url()).pathname, '/maintenance');
    // The profile limit field is optional: empty leaves the server default, a value is sent as `limit`.
    await page.route('**/tiktok/download-profile', (route) =>
      route.fulfill({ json: { username: 'alice', downloaded: 0, skipped: 3, failed: [] } }),
    );
    await add.click();
    await dialog.getByText('TikTok profile').click();
    await dialog.getByLabel('TikTok username').fill('alice');
    const profileRequest = async () => {
      const request = page.waitForRequest('**/tiktok/download-profile');
      await dialog.getByRole('button', { name: 'Download profile' }).click();
      const body = (await request).postDataJSON();
      await dialog.getByText('@alice: downloaded 0, skipped 3 already-saved.').waitFor();
      return body;
    };
    assert.equal((await profileRequest()).limit, undefined);
    await dialog.getByLabel('Newest posts to check').fill('700');
    assert.equal((await profileRequest()).limit, 700);
    await dialog.getByRole('button', { name: 'Close add media dialog' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await add.click();
    await dialog.getByRole('button', { name: 'Close add media dialog' }).click();
    await dialog.waitFor({ state: 'hidden' });
  } finally {
    await context.close();
  }
}
module.exports = { runAddMediaScenarios };
