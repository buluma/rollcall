'use strict';
/* global window, HTMLMediaElement */
const assert = require('assert');

// Sound Trails phase 1 (RC-75): the viewer's "Same sound" link (only for
// clips with a known sound), the /sound page's matches, and its unknown,
// locked and missing states. The API is mocked; its rules are covered by
// tests/faceRoutes.test.js.
async function runSoundScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = () => Promise.resolve();
      HTMLMediaElement.prototype.pause = () => {};
    });
    const sound = { id: '730', title: 'Espresso', author: 'Sabrina', original: false };
    const a = { url: '/media-files/a.mp4', type: 'video', music: sound };
    const b = { url: '/media-files/b.mp4', type: 'video', music: sound };
    const c = { url: '/media-files/c.mp4', type: 'video', music: sound };
    const silent = { url: '/media-files/silent.mp4', type: 'video' };
    const responses = {
      [a.url]: { json: { source: a, sound, files: [b, c], total: 2 } },
      [b.url]: { json: { source: b, sound, files: [a, c], total: 2 } },
      [silent.url]: { json: { source: silent, sound: null, files: [], total: 0 } },
      '/media-files/secret.mp4': { status: 403, json: { error: 'Vault locked' } },
    };
    await page.route('**/api/media/sound?**', (route) => {
      const url = new URL(route.request().url()).searchParams.get('url');
      return route.fulfill(responses[url] || { status: 404, json: { error: 'Media not found' } });
    });

    await page.goto(`${baseUrl}/sound?url=${encodeURIComponent(a.url)}`);
    await page.getByText('♫ Espresso · Sabrina').waitFor();
    const grid = page.locator('#sound-media-grid');
    await grid.waitFor();
    assert.equal(await grid.locator('.media-card').count(), 2);
    await page.getByText('2 other clips use this sound.').waitFor();

    // From a match, "Same sound" re-centres the page on it.
    await grid.locator('.media-card').first().click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    await viewer.waitFor();
    const sameSound = viewer.getByRole('link', { name: 'Same sound' });
    assert.equal(await sameSound.getAttribute('href'), `/sound?url=${encodeURIComponent(b.url)}`);
    await sameSound.click();
    await page.waitForURL(/\/sound\?url=%2Fmedia-files%2Fb\.mp4$/);
    await viewer.waitFor({ state: 'hidden' });
    await grid.waitFor();

    // A clip without a known sound has no "Same sound" link in the viewer.
    await page.locator('.similar-source .media-card').click();
    await viewer.waitFor();
    assert.equal(await viewer.getByRole('link', { name: 'Same sound' }).count(), 1);
    await page.keyboard.press('Escape');

    await page.goto(`${baseUrl}/sound?url=${encodeURIComponent(silent.url)}`);
    await page.getByText("The sound this clip uses isn't known yet.", { exact: false }).waitFor();
    await page.locator('.similar-source .media-card').click();
    await viewer.waitFor();
    assert.equal(await viewer.getByRole('link', { name: 'Same sound' }).count(), 0);
    await page.keyboard.press('Escape');

    await page.goto(`${baseUrl}/sound?url=${encodeURIComponent('/media-files/secret.mp4')}`);
    await page.getByText('Unlock the Vault to see clips with this sound.').waitFor();
    await page.goto(`${baseUrl}/sound?url=${encodeURIComponent('/media-files/gone.mp4')}`);
    await page.getByText('This item is no longer in the library.').waitFor();

    // Locking the Vault asks the server again.
    let asked = 0;
    await page.route('**/api/media/sound?**', (route) => {
      asked++;
      return route.fulfill(responses[a.url]);
    });
    await page.goto(`${baseUrl}/sound?url=${encodeURIComponent(a.url)}`);
    await grid.waitFor();
    const before = asked;
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await page.waitForTimeout(500);
    assert.ok(asked > before, 'a Vault lock re-fetches the page');
  } finally {
    await context.close();
  }
}
module.exports = { runSoundScenarios };
