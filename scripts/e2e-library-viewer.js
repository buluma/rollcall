'use strict';
/* global document */
const assert = require('assert');

// The Library media viewer's "Find similar images" and "Reveal in Library"
// actions must lead somewhere in the SvelteKit client.
async function runLibraryViewerScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const lightboxHidden = () =>
      page.waitForFunction(() => document.querySelector('.lightbox')?.hidden !== false);

    // Reverse search hands the image to Duplicates and runs the search there.
    let searched = false;
    await page.route('**/api/media/reverse-search', (route) => {
      searched = route.request().method() === 'POST';
      return route.fulfill({ json: { matches: [], indexedCount: 0 } });
    });
    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).click();
    await page.getByRole('button', { name: 'Find similar images' }).click();
    await page.waitForURL((url) => url.pathname === '/duplicates');
    await page.getByText('No images are indexed yet.', { exact: false }).waitFor();
    assert.equal(searched, true);
    await lightboxHidden();

    // Reveal from within the Library: same route, so the page must react to
    // the URL change rather than only reading it on mount.
    await page.goto(`${baseUrl}/library`);
    const search = page.getByRole('searchbox', { name: 'Search media' });
    await search.fill('nothing-matches-this');
    await page.getByText('No matching media.', { exact: false }).waitFor();
    await search.fill('');
    await page.getByRole('button', { name: 'Open image second.jpg' }).click();
    await page.getByRole('link', { name: 'Reveal in Library' }).click();
    // The page is already at /library, so wait on the search box rather than the URL.
    await page.waitForFunction(
      () => document.getElementById('photo-search')?.value === 'second.jpg',
    );
    await page.waitForURL((url) => url.pathname === '/library' && !url.searchParams.has('reveal'));
    await page.getByRole('button', { name: 'Open image second.jpg' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Open image first.jpg' }).count(), 0);
    await lightboxHidden();

    // A legacy reveal link arriving from another page applies on mount.
    await page.goto(`${baseUrl}/favorites`);
    await page.goto(
      `${baseUrl}/library?reveal=${encodeURIComponent('/media-files/first.jpg')}&tag=unrelated`,
    );
    await page.waitForURL(
      (url) =>
        url.pathname === '/library' &&
        !url.searchParams.has('reveal') &&
        !url.searchParams.has('tag'),
    );
    assert.equal(await search.inputValue(), 'first.jpg');
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
    await page.goto(baseUrl + '/library?sort=date-desc');
    const grid = page.locator('#media-grid');
    await grid.locator('.media-thumb img').first().waitFor();
    await page.getByRole('button', { name: 'Compact grid' }).click();
    assert.equal(await grid.getAttribute('data-density'), 'compact');
    await page.getByRole('button', { name: 'Square thumbnails' }).click();
    await page.reload();
    const thumb = grid.locator('.media-thumb img').first();
    await thumb.waitFor();
    const bounds = await thumb.boundingBox();
    assert.equal(bounds.width, bounds.height);
    const day = grid.locator('.media-date-header button').first();
    await day.click();
    assert.equal(await day.getAttribute('aria-expanded'), 'false');
    await day.click();
    await page.getByRole('button', { name: 'Videos', exact: true }).click();
    await page.getByText('No matching media.', { exact: false }).waitFor();
    await page.locator('#media-type-filter').getByText('All', { exact: true }).click();
    await thumb.waitFor();
  } finally {
    await context.close();
  }
}
module.exports = { runLibraryViewerScenarios };
