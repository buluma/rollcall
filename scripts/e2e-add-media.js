'use strict';
const assert = require('assert');

async function runAddMediaScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    let uploaded = 0;
    await page.route('**/api/media/upload', (route) => {
      uploaded++;
      return route.fulfill({ json: { total: 1 } });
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
    await dialog
      .getByLabel('Images and videos to upload')
      .setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('fixture') });
    await dialog.getByRole('button', { name: 'Upload files' }).click();
    await dialog.getByText('1 file uploaded and saved. Queued for face detection.').waitFor();
    assert.equal(uploaded, 1);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await add.evaluate((node) => node === node.ownerDocument.activeElement), true);
    assert.equal(new URL(page.url()).pathname, '/maintenance');
    await add.click();
    await dialog.getByRole('button', { name: 'Close add media dialog' }).click();
    await dialog.waitFor({ state: 'hidden' });
  } finally {
    await context.close();
  }
}
module.exports = { runAddMediaScenarios };
