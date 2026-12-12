'use strict';
/* global window, HTMLMediaElement */
const assert = require('assert');

// "Find more like this" (RC-74): the viewer's link to /similar, the source
// and its ranked matches, the not-indexed / unavailable / locked states, and
// a reload when the Vault locks.
async function runSimilarScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = () => Promise.resolve();
      HTMLMediaElement.prototype.pause = () => {};
    });
    const pool = { url: '/media-files/pool.jpg', type: 'image', description: 'summer pool' };
    const dress = { url: '/media-files/dress.mp4', type: 'video', score: 0.91 };
    const plain = { url: '/media-files/plain.jpg', type: 'image', score: 0.84 };
    const responses = {
      '/media-files/pool.jpg': {
        json: { source: pool, state: 'ok', files: [dress, plain], total: 2 },
      },
      '/media-files/dress.mp4': {
        json: {
          source: { url: dress.url, type: 'video' },
          state: 'not_indexed',
          files: [],
          total: 0,
        },
      },
      '/media-files/plain.jpg': { status: 503, json: { error: 'similar_unavailable' } },
    };
    const requested = [];
    await page.route('**/api/media/similar?**', (route) => {
      const url = new URL(route.request().url()).searchParams.get('url');
      requested.push(url);
      return route.fulfill(responses[url] || { status: 404, json: { error: 'Media not found' } });
    });

    await page.goto(`${baseUrl}/similar?url=${encodeURIComponent(pool.url)}`);
    const grid = page.locator('#similar-media-grid');
    await grid.waitFor();
    assert.equal(await grid.locator('.media-card').count(), 2);
    assert.equal(await page.getByRole('heading', { name: 'Original item' }).count(), 1);
    await page.getByRole('heading', { name: '2 similar items' }).waitFor();
    await page.getByText('Most similar first.', { exact: true }).waitFor();
    assert.equal(
      await page.locator('.similar-source .media-card').count(),
      1,
      'the source stays visible for context',
    );

    // Opening a match, then "More like this" from the viewer, re-centres the page on it.
    await grid.locator('.media-card').first().click();
    const viewer = page.getByRole('dialog', { name: 'Media viewer' });
    await viewer.waitFor();
    const moreLikeThis = viewer.getByRole('link', { name: 'More like this' });
    assert.equal(
      await moreLikeThis.getAttribute('href'),
      `/similar?url=${encodeURIComponent(dress.url)}`,
    );
    await moreLikeThis.click();
    await page.waitForURL(/\/similar\?url=%2Fmedia-files%2Fdress\.mp4$/);
    await viewer.waitFor({ state: 'hidden' });
    await page.getByText('This item has not been indexed for visual search yet.').waitFor();
    assert.equal(await grid.count(), 0);

    // A direct link has no originating viewer to go back to.
    const direct = await context.newPage();
    await direct.route('**/api/media/similar?**', (route) => route.fulfill(responses[dress.url]));
    await direct.goto(`${baseUrl}/similar?url=${encodeURIComponent(dress.url)}`);
    await direct.getByRole('button', { name: 'Open original item', exact: true }).press('Enter');
    const originalViewer = direct.getByRole('dialog', { name: 'Media viewer' });
    await originalViewer.waitFor();
    assert.equal(await originalViewer.locator('video').getAttribute('src'), dress.url);
    await direct.close();

    await page.goto(`${baseUrl}/similar?url=${encodeURIComponent(plain.url)}`);
    await page.getByText('Visual search is unavailable right now. Try again later.').waitFor();

    await page.goto(`${baseUrl}/similar?url=${encodeURIComponent('/media-files/gone.jpg')}`);
    await page.getByText('This item is no longer in the library.').waitFor();

    // Locking the Vault asks the server again; a vaulted source then 403s.
    await page.goto(`${baseUrl}/similar?url=${encodeURIComponent(pool.url)}`);
    await grid.waitFor();
    responses[pool.url] = { status: 403, json: { error: 'Vault locked' } };
    const before = requested.length;
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await page.getByText('Unlock the Vault to find media like this item.').waitFor();
    assert.equal(requested.length, before + 1);
    assert.equal(await grid.count(), 0);
    assert.equal(await page.locator('.similar-source').count(), 0);
  } finally {
    await context.close();
  }
}
module.exports = { runSimilarScenarios };
