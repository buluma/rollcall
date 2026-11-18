'use strict';
/* global document */
const assert = require('assert');

// The Slideshow's caption is the SvelteKit media metadata component, not the
// legacy renderMediaCardMeta, so the page no longer loads the legacy scripts.
async function runMediaMetaScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const legacyScripts = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (['/common.js', '/lightbox.js'].includes(pathname)) legacyScripts.push(pathname);
    });
    const files = [
      {
        url: '/media-files/first.jpg',
        type: 'image',
        author: { handle: '@alice', name: 'Alice A', avatarUrl: '/favicon.svg' },
        stats: { likes: 1500, comments: 3 },
        description: 'Sunset  walk #beach #café',
        createdAt: 1735689600,
      },
      { url: '/media-files/second.jpg', type: 'image' },
    ];
    await page.route('**/api/media/media-list?*', (route) =>
      route.fulfill({ json: { files, total: files.length } }),
    );
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: [] } }),
    );
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [{ id: 'p-alice', name: '@Alice' }] } }),
    );

    await page.goto(`${baseUrl}/overview`);
    const caption = page.locator('#overview-caption');
    const author = caption.getByRole('link', { name: '@alice' });
    await author.waitFor();
    // The author links to the matching person once the lookup resolves.
    await page.waitForFunction(
      () =>
        document.querySelector('#overview-caption .media-author a')?.getAttribute('href') ===
        '/person/p-alice',
    );
    assert.equal(await author.getAttribute('title'), 'Alice A · @alice');
    assert.equal(await caption.locator('.media-author-avatar').count(), 1);
    assert.equal(await caption.locator('.media-stats').textContent(), '❤ 1.5K  💬 3');
    assert.equal(await caption.locator('.media-description').textContent(), 'Sunset walk');
    assert.deepEqual(await caption.locator('.media-tags .tag-chip').allTextContents(), [
      '#beach',
      '#café',
    ]);
    assert.ok((await caption.locator('.media-date').textContent()).length > 0);

    // A file with no metadata hides the caption entirely.
    await page.getByRole('button', { name: 'Next' }).click();
    await caption.waitFor({ state: 'hidden' });
    assert.deepEqual(legacyScripts, [], 'the Slideshow should not load legacy scripts');
  } finally {
    await context.close();
  }
}
module.exports = { runMediaMetaScenarios };
