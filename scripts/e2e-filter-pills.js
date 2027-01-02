'use strict';
const assert = require('assert');

// Active-filter pills (RC-82): People, Library and Favorites show what is
// filtering the view, even with the filter panel closed, and each pill or
// "Clear all" removes it.
async function runFilterPillScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const pills = (id) => page.locator(`#${id} .active-filter-pill`);

    // People hides one-match people by default; the pill says so.
    await page.goto(`${baseUrl}/`);
    const peoplePill = page.getByRole('button', {
      name: 'Remove filter: Hiding people with one match',
    });
    await peoplePill.waitFor();
    assert.equal(
      await page.locator('#people-filter-panel').isHidden(),
      true,
      'shown with the panel closed',
    );
    await peoplePill.click();
    await peoplePill.waitFor({ state: 'detached' });
    assert.equal(await pills('people-active-filters').count(), 0);

    // Library: a chosen type and face status become pills, labelled.
    await page.goto(`${baseUrl}/library`);
    const filtersSummary = page.locator('summary', { hasText: /^Filters/ });
    if (await page.locator('#library-panel-0').isHidden()) await filtersSummary.click();
    await page.locator('#media-type-filter').getByRole('button', { name: 'Videos' }).click();
    await page.locator('#media-coverage-filter').getByRole('button', { name: 'No faces' }).click();
    await page.getByRole('button', { name: 'Remove filter: Type: Videos' }).waitFor();
    await page.getByRole('button', { name: 'Remove filter: Faces: No faces' }).waitFor();
    await filtersSummary.click();
    await page.locator('#library-panel-0').waitFor({ state: 'hidden' });
    assert.equal(
      await pills('library-active-filters').count(),
      2,
      'still visible with Filters closed',
    );
    await page.getByRole('button', { name: 'Remove filter: Type: Videos' }).click();
    await page
      .getByRole('button', { name: 'Remove filter: Type: Videos' })
      .waitFor({ state: 'detached' });
    assert.deepEqual(await pills('library-active-filters').allTextContents(), ['Faces: No faces×']);
    await page.locator('#library-clear-filters').click();
    await page.locator('#library-active-filters').waitFor({ state: 'detached' });

    // Sort and density stay visible outside the advanced panels.
    if (await page.locator('#library-panel-0').isHidden()) await filtersSummary.click();
    assert.equal(
      await page.locator('.library-primary-toolbar #media-sort option:checked').textContent(),
      'Sort: newest first',
    );
    const view = page.locator('summary', { hasText: /^View$/ });
    assert.equal(await view.count(), 1);
    await view.press('Enter');
    assert.equal(await page.locator('#media-view option:checked').textContent(), 'Group by: date');
    assert.equal(await page.locator('.density button[aria-pressed=true]').count(), 1);

    // selectOption sets the value once; typing into a native select relies on
    // typeahead, which fires change per matching key and raced the re-render.
    await page.locator('#media-view').selectOption({ label: 'Group by: none' });
    assert.equal(await page.locator('#media-view').inputValue(), 'grid');
    await page.locator('summary', { hasText: /^Collections$/ }).press('Enter');
    const saveFilters = page.getByRole('button', { name: 'Save these filters' });
    assert.equal(await saveFilters.count(), 0);
    assert.equal(await page.locator('#library-panel-2 a[href="/favorites"]').count(), 0);
    await page.locator('#media-type-filter').getByRole('button', { name: 'Videos' }).press('Enter');
    page.once('dialog', (dialog) => dialog.accept('Video collection'));
    await saveFilters.press('Enter');
    const collection = page.getByRole('combobox', { name: 'Open a saved collection' });
    await collection
      .locator('option', { hasText: 'Video collection' })
      .waitFor({ state: 'attached' });
    await page.locator('#library-clear-filters').press('Enter');
    await collection.selectOption({ label: 'Video collection' });
    await page.getByRole('heading', { name: 'Video collection' }).waitFor();
    await page.getByText('No media in this album.').waitFor();
    assert.equal(
      await page.getByRole('button', { name: 'Remove filter: Type: Videos' }).count(),
      0,
    );
    await page.getByRole('link', { name: 'Library', exact: true }).click();
    await page.waitForURL(`${baseUrl}/library`);

    // Hashtags (RC-83): generic tags stay out of the quick-picks but can be
    // found by name, and the count line is formatted and adds up.
    await page.route('**/api/media/tags', (route) =>
      route.fulfill({
        json: {
          tags: [
            { tag: '#fyp', count: 2000, generic: true },
            { tag: '#nairobi', count: 40, generic: false },
            { tag: '#food', count: 12, generic: false },
          ],
        },
      }),
    );
    await page.reload();
    if (await page.locator('#library-panel-0').isHidden()) await filtersSummary.click();
    const tagList = page.locator('#media-tag-list');
    await tagList.getByRole('button', { name: '#nairobi (40)' }).waitFor();
    assert.equal(await tagList.getByRole('button', { name: /#fyp/ }).count(), 0);
    await page.locator('#media-tag-search').fill('FYP');
    await page.locator('#media-tag-search').dispatchEvent('change');
    await page.getByRole('button', { name: 'Remove filter: Tag: #fyp' }).waitFor();
    assert.equal(await page.locator('#media-tag-search').inputValue(), '');
    // The chosen generic tag now shows among the chips, selected.
    await tagList.locator('.tag-chip.active', { hasText: '#fyp' }).waitFor();
    await page.locator('#library-clear-filters').click();
    await page.locator('#library-active-filters').waitFor({ state: 'detached' });
    assert.match(
      await page.locator('#media-type-summary').textContent(),
      /^Showing [\d,]+ · [\d,]+ photos? · [\d,]+ videos?( · [\d,]+ more in the Vault)?$/,
    );

    // Favorites: a type filter becomes a pill, and "Clear all" clears it.
    let media = [{ url: '/media-files/example.mp4', type: 'video' }];
    await page.route(/media-list\?.*favoritesOnly=true/, (route) => {
      const type = new URL(route.request().url()).searchParams.get('type');
      const files = media.filter((file) => !type || file.type === type);
      return route.fulfill({ json: { files, total: files.length } });
    });
    await page.goto(`${baseUrl}/favorites`);
    await page.locator('#media-grid').waitFor();
    // The page is already the favorites, and a collection cannot hold them.
    const types = page.locator('#media-type-filter');
    assert.deepEqual(await types.getByRole('button').allTextContents(), [
      'All',
      'Photos',
      'Videos',
      'Recently added',
    ]);
    assert.equal(await page.locator('summary', { hasText: 'Collections' }).count(), 0);
    await types.getByRole('button', { name: 'Photos' }).click();
    await page.getByText('No matching media.', { exact: false }).waitFor();
    const browse = page.getByRole('link', { name: 'Browse Library', exact: true });
    assert.equal(await browse.count(), 0);
    await page.getByRole('button', { name: 'Remove filter: Type: Photos' }).waitFor();
    await page.locator('#library-clear-filters').press('Enter');
    await page.locator('#media-grid').waitFor();

    media = [];
    await page.reload();
    await browse.waitFor();
    await browse.press('Enter');
    await page.waitForURL((url) => url.pathname === '/library');
    await page.route(/media-list\?.*favoritesOnly=true/, (route) =>
      route.fulfill({ status: 500, json: { error: 'Unavailable' } }),
    );
    await page.goto(`${baseUrl}/favorites`);
    await page.getByText('Could not load media: Unavailable').waitFor();
    assert.equal(await browse.count(), 0);
  } finally {
    await context.close();
  }
}
module.exports = { runFilterPillScenarios };
