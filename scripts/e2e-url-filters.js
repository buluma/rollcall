'use strict';
/* global document, window, history */
const assert = require('assert');

// Browse filters live in the URL (RC-84): a filtered People, Library or
// Favorites view survives a reload, opens from a pasted link in a fresh
// browser, and back/forward returns to earlier filtered views. The one-shot
// ?reveal= and ?collection= links keep working alongside them.
async function runUrlFilterScenarios(browser, signIn, baseUrl) {
  const pillTexts = (page, id) => page.locator(`#${id} .active-filter-pill`).allTextContents();
  const query = (page) => new URL(page.url()).search;
  const waitForQuery = (page, expected) =>
    page.waitForURL((url) => url.search === expected, { timeout: 5000 });
  // Clicks a same-origin link the way the sidebar or a tag chip would, so
  // SvelteKit handles it as a client-side navigation.
  const followLink = (page, href) =>
    page.evaluate((target) => {
      const link = document.createElement('a');
      link.href = target;
      document.body.append(link);
      link.click();
      link.remove();
    }, href);

  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const search = page.getByRole('searchbox', { name: 'Search media' });
    const first = page.getByRole('button', { name: 'Open image first.jpg' });
    const second = page.getByRole('button', { name: 'Open image second.jpg' });

    // Library: set filters and the URL says what they are. Typing a search
    // replaces the history entry rather than adding one per keystroke.
    await page.goto(`${baseUrl}/library`);
    await first.waitFor();
    const filtersSummary = page.locator('summary', { hasText: /^Filters/ });
    if (await page.locator('#library-panel-0').isHidden()) await filtersSummary.click();
    await page.locator('#media-type-filter').getByRole('button', { name: 'Photos' }).click();
    await waitForQuery(page, '?type=image');
    await page.locator('.library-primary-toolbar #media-sort').selectOption('date-asc');
    await waitForQuery(page, '?type=image&sort=date-asc');
    const entries = await page.evaluate(() => history.length);
    await search.pressSequentially('first', { delay: 40 });
    await waitForQuery(page, '?search=first&type=image&sort=date-asc');
    assert.equal(await page.evaluate(() => history.length), entries, 'search replaces the entry');
    await second.waitFor({ state: 'detached' });

    // A reload restores the filters, their pills and the results.
    await page.reload();
    await first.waitFor();
    assert.equal(await search.inputValue(), 'first');
    assert.deepEqual(await pillTexts(page, 'library-active-filters'), [
      'Search: first×',
      'Type: Photos×',
    ]);
    assert.equal(await second.count(), 0);
    assert.equal(query(page), '?search=first&type=image&sort=date-asc');

    // Back/forward between filtered views of the same page.
    await followLink(page, '/library?search=second');
    await second.waitFor();
    await first.waitFor({ state: 'detached' });
    assert.deepEqual(await pillTexts(page, 'library-active-filters'), ['Search: second×']);
    await page.goBack();
    await waitForQuery(page, '?search=first&type=image&sort=date-asc');
    await first.waitFor();
    assert.equal(await search.inputValue(), 'first');
    assert.deepEqual(await pillTexts(page, 'library-active-filters'), [
      'Search: first×',
      'Type: Photos×',
    ]);
    await page.goForward();
    await waitForQuery(page, '?search=second');
    await second.waitFor();
    assert.equal(await search.inputValue(), 'second');

    // Back from another page returns to the filtered Library.
    await page.locator('.sidebar').getByRole('link', { name: 'Favorites' }).click();
    await page.waitForURL((url) => url.pathname === '/favorites');
    await page.goBack();
    await waitForQuery(page, '?search=second');
    await second.waitFor();
    assert.equal(await search.inputValue(), 'second');

    // A bare tag link keeps the other filters, clears the search and stays
    // in the URL as the tag filter.
    await followLink(page, '/library?type=image');
    await waitForQuery(page, '?type=image');
    await followLink(page, '/library?tag=%23nothing');
    await waitForQuery(page, '?tag=%23nothing&type=image');
    assert.deepEqual(await pillTexts(page, 'library-active-filters'), [
      'Tag: #nothing×',
      'Type: Photos×',
    ]);

    // ?reveal= still clears what could hide the file, then gives way to the
    // mirrored search.
    await page.goto(
      `${baseUrl}/library?type=video&reveal=${encodeURIComponent('/media-files/first.jpg')}`,
    );
    await waitForQuery(page, '?search=first.jpg');
    await first.waitFor();
    assert.equal(await search.inputValue(), 'first.jpg');

    // Album membership survives a sort override, refinements, reload, and Back.
    const csrf = (await context.cookies()).find((cookie) => cookie.name === 'rollcall_csrf').value;
    async function createAlbum(name, filters) {
      const response = await context.request.post(`${baseUrl}/api/media/collections`, {
        headers: { 'X-Rollcall-CSRF': csrf },
        data: { name, filters },
      });
      assert.equal(response.status(), 201);
      return (await response.json()).collection;
    }
    const collection = await createAlbum('First photos', {
      search: 'first',
      type: 'image',
      sort: 'name',
      vault: 'unvaulted',
    });
    const mixed = await createAlbum('All photos', { type: 'image' });
    const identity = `?collection=${encodeURIComponent(collection.id)}`;
    try {
      await page.goto(`${baseUrl}/library${identity}&search=first&type=image&sort=name`);
      await page.getByRole('heading', { name: 'First photos' }).waitFor({ timeout: 5000 });
      await first.waitFor();
      assert.equal(await second.count(), 0);
      assert.equal(await search.inputValue(), '');
      const sort = page.locator('.library-primary-toolbar #media-sort');
      assert.equal(await sort.inputValue(), 'name');
      await sort.selectOption('date-desc');
      await waitForQuery(page, `${identity}&sort=date-desc`);
      await page.getByRole('button', { name: 'Square thumbnails' }).click();
      await page.reload();
      await first.waitFor();
      assert.equal(await sort.inputValue(), 'date-desc');
      assert.equal(
        await page.getByRole('button', { name: 'Square thumbnails' }).getAttribute('aria-pressed'),
        'true',
      );
      await search.fill('second');
      await waitForQuery(page, `${identity}&filter-search=second&sort=date-desc`);
      await first.waitFor({ state: 'detached' });
      assert.equal(await second.count(), 0);
      await page.getByRole('button', { name: 'Clear all' }).click();
      await waitForQuery(page, `${identity}&sort=date-desc`);
      await first.waitFor();
      await page.getByRole('link', { name: 'Back to Albums' }).click();
      await page.waitForURL((url) => url.pathname === '/albums');
      await page.goBack();
      await first.waitFor();
      await waitForQuery(page, `${identity}&sort=date-desc`);

      // Another album in the same view loads the people of its own scope again.
      const names = (mixed) =>
        page.waitForRequest((request) => {
          const { pathname, searchParams } = new URL(request.url());
          return pathname.endsWith('/persons-names') && searchParams.has('albumBrowse') === mixed;
        });
      const openSaved = async (name) => {
        const panel = page.locator('#saved-collection');
        if (!(await panel.isVisible()))
          await page.locator('summary[aria-controls="library-panel-2"]').click();
        await panel.selectOption({ label: name });
        await page.getByRole('heading', { name }).waitFor();
      };
      const mixedNames = names(true);
      await openSaved('All photos');
      await mixedNames;
      const libraryNames = names(false);
      await openSaved('First photos');
      await libraryNames;
      await first.waitFor();
      await page.getByRole('link', { name: 'Open in Search' }).click();
      await page.waitForURL((url) => url.pathname === '/search');
      await second.waitFor();
    } finally {
      for (const { id } of [collection, mixed])
        await context.request.delete(`${baseUrl}/api/media/collections/${id}`, {
          headers: { 'X-Rollcall-CSRF': csrf },
        });
    }

    // The original hashtag URL identifies the album, even when extra filters are cleared.
    await page.goto(`${baseUrl}/albums/browse?tag=%23nothing`);
    await page.getByRole('heading', { name: '#nothing' }).waitFor();
    await search.fill('first');
    await waitForQuery(page, '?tag=%23nothing&search=first');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await waitForQuery(page, '?tag=%23nothing');
    await page.getByText(/No media in this album/).waitFor();
    assert.equal(await first.count(), 0);

    // A Vault-only album keeps its identity and presents the existing unlock form.
    const vaultAlbum = await createAlbum('Private photos', { type: 'image', vault: 'vaulted' });
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: false } }),
    );
    try {
      await page.goto(`${baseUrl}/vault?collection=${encodeURIComponent(vaultAlbum.id)}`);
      await page.getByRole('heading', { name: 'Private photos' }).waitFor();
      await page.getByRole('heading', { name: 'Vault locked' }).waitFor();
      assert.equal(await page.locator('#media-grid').count(), 0);
      assert.equal(new URL(page.url()).searchParams.get('collection'), vaultAlbum.id);
    } finally {
      await page.unroute('**/api/vault/status');
      await context.request.delete(`${baseUrl}/api/media/collections/${vaultAlbum.id}`, {
        headers: { 'X-Rollcall-CSRF': csrf },
      });
    }

    // People: unchecked defaults and a sort round-trip through a reload.
    await page.goto(`${baseUrl}/`);
    await page.getByRole('button', { name: 'Remove filter: Hiding people with one match' }).click();
    await waitForQuery(page, '?singles=show');
    if (await page.locator('#people-filter-panel').isHidden()) {
      await page.locator('summary[aria-controls="people-filter-panel"]').click();
    }
    await page.getByLabel('Sort people by').selectOption('latest');
    await waitForQuery(page, '?singles=show&sort=latest');
    await page.reload();
    await page.getByLabel('Sort people by').waitFor({ state: 'attached' });
    assert.equal(await page.getByLabel('Sort people by').inputValue(), 'latest');
    assert.equal(await pillTexts(page, 'people-active-filters').then((p) => p.length), 0);
    assert.equal(query(page), '?singles=show&sort=latest');
  } finally {
    await context.close();
  }

  // A filter that changes while the one before is being written to the URL wins.
  const quick = await browser.newContext();
  try {
    await signIn(quick);
    const page = await quick.newPage();
    // Runs `change` at the moment the address becomes `when`.
    const onAddress = (when, change) =>
      page.evaluate(
        ([search, source]) => {
          const replace = history.replaceState;
          history.replaceState = function (state, title, url) {
            replace.call(this, state, title, url);
            if (window.location.search !== search) return;
            history.replaceState = replace;
            new Function(source)();
          };
        },
        [when, change],
      );
    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
    await onAddress(
      '?type=image',
      `[...document.querySelectorAll('button')].find((b) => b.textContent === 'Videos').click()`,
    );
    await page.locator('#media-type-filter').getByRole('button', { name: 'Photos' }).click();
    await waitForQuery(page, '?type=video');

    await page.goto(`${baseUrl}/`);
    await page.getByLabel('Sort people by').waitFor({ state: 'attached' });
    const pick = (value) =>
      `const sort = document.querySelector('[aria-label="Sort people by"]');
       sort.value = '${value}';
       sort.dispatchEvent(new Event('change', { bubbles: true }));`;
    await onAddress('?sort=latest', pick('added'));
    await page.evaluate((source) => new Function(source)(), pick('latest'));
    await waitForQuery(page, '?sort=added');
  } finally {
    await quick.close();
  }

  // A pasted link opens the same view in a fresh browser with no session;
  // invalid values are dropped and unrelated params are left alone.
  const fresh = await browser.newContext();
  try {
    await signIn(fresh);
    const page = await fresh.newPage();
    await page.goto(`${baseUrl}/library?search=second&type=image&date=yesterday&ref=chat`);
    await page.getByRole('button', { name: 'Open image second.jpg' }).waitFor();
    assert.deepEqual(await pillTexts(page, 'library-active-filters'), [
      'Search: second×',
      'Type: Photos×',
    ]);
    await waitForQuery(page, '?ref=chat&search=second&type=image');
    assert.equal(
      await page.evaluate(() => window.scrollY),
      0,
      'a pasted link opens at the top of the grid',
    );

    await page.goto(`${baseUrl}/?favorites=1&date=week`);
    await page.getByRole('button', { name: 'Remove filter: Favorites only' }).waitFor();
    assert.deepEqual(await pillTexts(page, 'people-active-filters'), [
      'Hiding people with one match×',
      'Favorites only×',
      'Date: Last 7 days×',
    ]);

    // Favorites: a person with no favorites is dropped once they've loaded.
    await page.goto(`${baseUrl}/favorites?type=video&date=older&person=Nobody`);
    await waitForQuery(page, '?type=video&date=older');
    assert.deepEqual(await pillTexts(page, 'library-active-filters'), [
      'Date: Older×',
      'Type: Videos×',
    ]);
  } finally {
    await fresh.close();
  }
}

module.exports = { runUrlFilterScenarios };
