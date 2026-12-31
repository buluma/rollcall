'use strict';
/* global document, window */
const assert = require('assert');

// Small People and person-page behaviors the legacy pages had: infinite
// scroll, People empty-state actions, Escape handling, "/" from a
// person, reported bulk-favorite failures, cleared unknown "Move to" names,
// and busy/result states on the Favorite and Download buttons.
async function runPeoplePolishScenarios(browser, signIn, baseUrl, webUrl) {
  const context = await browser.newContext({
    colorScheme: 'dark',
    viewport: { width: 1280, height: 800 },
  });
  try {
    await signIn(context);
    const page = await context.newPage();
    // The smoke proxy still serves the legacy People page at "/".
    await page.route(
      (url) => url.pathname === '/' || url.pathname === '/__data.json',
      async (route) => {
        const url = new URL(route.request().url());
        return route.fulfill({
          response: await route.fetch({ url: `${webUrl}${url.pathname}${url.search}` }),
        });
      },
    );
    let ids = Array.from({ length: 130 }, (_, i) => `p${String(130 - i).padStart(3, '0')}`);
    let vaultLocked = false;
    const vaultShare = { p130: 'all', p129: 'some' };
    const person = (id) => ({
      id,
      name: `Person ${id.slice(1)}`,
      count: 3,
      confidence: 0.9,
      mediaUrls: ['/media-files/a.jpg', '/media-files/b.jpg', '/media-files/a.jpg'],
      isUnidentified: id === 'p127',
      vaultShare: vaultShare[id],
    });
    const initial = Promise.withResolvers();
    const delayedReview = Promise.withResolvers();
    let pendingReview = ['p127', 'p126'];
    await page.route(/\/api\/media\/persons\?/, async (route) => {
      await initial.promise;
      const params = new URL(route.request().url()).searchParams;
      if (params.get('qualityReview') === 'unreviewed') {
        await delayedReview.promise;
        return route.fulfill({
          json: { persons: pendingReview.map(person), total: pendingReview.length },
        });
      }
      const vault = params.get('vault');
      if (vault === 'only' && vaultLocked)
        return route.fulfill({ status: 403, json: { error: 'Vault locked' } });
      if (vault) {
        const shown = ids.filter((id) => (vaultShare[id] === 'all') === (vault === 'only'));
        return route.fulfill({
          json: { persons: shown.slice(0, 60).map(person), total: shown.length },
        });
      }
      if (params.get('search') === 'unmatched')
        return route.fulfill({ json: { persons: [], total: 0 } });
      const offset = Number(params.get('offset') || 0);
      const limit = Number(params.get('limit') || 60);
      return route.fulfill({
        json: { persons: ids.slice(offset, offset + limit).map(person), total: ids.length },
      });
    });
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [person('p001'), person('p002')] } }),
    );
    const files = ['/media-files/a.jpg', '/media-files/b.jpg'].map((url) => ({
      url,
      type: 'image',
      ...(url.endsWith('b.jpg') ? { vaultId: 'vault_b' } : {}),
    }));
    await page.route(/\/api\/media\/persons\/p001(\?|$)/, async (route) => {
      if (route.request().method() === 'PATCH') {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return route.fulfill({ json: { favorite: true } });
      }
      return route.fulfill({
        json: {
          ...person('p001'),
          identityHandle: 'alice',
          faces: [{ id: 'f1', cropUrl: '/favicon.svg' }],
          files,
          total: files.length,
          tags: [],
        },
      });
    });
    await page.route('**/api/media/favorites', (route) => {
      if (route.request().method() !== 'POST') return route.fulfill({ json: { favorites: [] } });
      const { url } = route.request().postDataJSON();
      return url.endsWith('b.jpg')
        ? route.fulfill({ status: 500, json: { error: 'favorites store busy' } })
        : route.fulfill({ json: { favorited: true } });
    });
    // The handle below makes the person page ask for a TikTok profile summary;
    // left unmocked it would start the indexer's real browser scraper.
    await page.route('**/tiktok/profile-summary/*', (route) =>
      route.fulfill({ json: { ok: true, username: 'alice', stats: {} } }),
    );
    await page.route('**/tiktok/download-profile', (route) =>
      route.fulfill({ status: 502, json: { error: 'tikwm unavailable' } }),
    );

    const reviewed = [];
    await page.route('**/api/media/persons/*/quality-review', (route) => {
      reviewed.push([
        route.request().url().split('/').at(-2),
        route.request().postDataJSON().reviewed,
      ]);
      const [id, mark] = reviewed.at(-1);
      if (id === 'p126' && reviewed.filter(([key]) => key === id).length === 1)
        return route.fulfill({ status: 503, json: { error: 'Busy' } });
      if (mark) pendingReview = pendingReview.filter((key) => key !== id);
      if (reviewed.length === 4) return route.fulfill({ status: 503, json: { error: 'Busy' } });
      return route.fulfill({ json: { success: true } });
    });
    // Infinite scroll: reaching the bottom loads the next page by itself.
    await page.goto(`${baseUrl}/`);
    await page
      .getByRole('status', { name: 'Loading people' })
      .locator('.placeholder')
      .first()
      .waitFor();
    initial.resolve();
    await page.locator('.persons-grid .person-card').first().waitFor();

    // People with Vault files carry a badge that says whether all of them are.
    const cardBadge = (index) =>
      page.locator('.persons-grid .person-card').nth(index).locator('.vault-badge');
    assert.equal(await cardBadge(0).getAttribute('title'), 'Only in the Vault');
    assert.equal((await cardBadge(0).innerText()).trim(), '');
    assert.equal(await cardBadge(1).getAttribute('title'), 'Some files are in the Vault');
    assert.equal((await cardBadge(1).innerText()).trim(), 'Some');
    assert.equal(await cardBadge(2).count(), 0);

    const first = page.locator('.person-card').first();
    assert.match(await first.locator('.person-meta').innerText(), /2 media items/);
    assert.equal(
      await first.evaluate((el) => window.getComputedStyle(el).color),
      'rgb(240, 240, 242)',
    );
    await page.getByRole('button', { name: 'Select people' }).click();
    for (const name of ['Person 130', 'Person 129']) {
      await page.getByRole('checkbox', { name: 'Select ' + name }).check();
    }
    await page.getByRole('button', { name: 'Mark reviewed' }).click();
    await page.getByText('2 people updated').waitFor();
    assert.deepEqual(reviewed, [
      ['p130', true],
      ['p129', true],
    ]);
    await page.getByRole('button', { name: 'Select people' }).click();
    for (const name of ['Person 130', 'Person 129']) {
      await page.getByRole('checkbox', { name: 'Select ' + name }).check();
    }
    await page.getByRole('button', { name: 'Mark unreviewed' }).click();
    await page.getByText('1 could not be updated').waitFor();
    assert.equal(await page.getByRole('checkbox', { name: 'Select Person 129' }).isChecked(), true);
    assert.equal(
      await page.getByRole('checkbox', { name: 'Select Person 130' }).isChecked(),
      false,
    );
    await page.getByRole('button', { name: 'Mark unreviewed' }).click();
    await page.getByText('1 person updated').waitFor();
    assert.deepEqual(reviewed.slice(2), [
      ['p130', false],
      ['p129', false],
      ['p129', false],
    ]);
    const width = async () => (await first.boundingBox()).width;
    const normal = await width();
    await page.getByRole('button', { name: 'Compact grid' }).click();
    assert.ok((await width()) < normal);
    await page.reload();
    await first.waitFor();
    assert.equal(
      await page.getByRole('button', { name: 'Compact grid' }).getAttribute('aria-pressed'),
      'true',
    );
    await page.getByRole('button', { name: 'Comfortable grid' }).click();
    await first.locator('a').press('Space');
    await page.getByRole('dialog', { name: 'Person 130' }).waitFor();
    await page.keyboard.press('ArrowRight');
    await page.getByRole('dialog', { name: 'Person 129' }).waitFor();
    await page.keyboard.press('Escape');
    await first.locator('summary').click();
    await first.getByRole('button', { name: 'Quick preview' }).click();
    await page.getByRole('dialog', { name: 'Person 130' }).waitFor();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    // The sidebar animates out of the layout when crossing the mobile breakpoint.
    await page.waitForFunction(
      () => document.querySelector('#main-content').getBoundingClientRect().left === 0,
    );
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.equal(
      await page
        .locator('.persons-grid')
        .evaluate((grid) => window.getComputedStyle(grid).gridTemplateColumns.split(' ').length),
      2,
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('button', { name: 'Add name', exact: true }).click();
    await page.locator('.name-row input').press('Escape');

    const select = page.getByRole('button', { name: 'Select people' });
    const groups = page.locator('.groups');
    await groups.getByText('Needs review').click();
    await page.locator('.persons-grid[aria-busy="true"]').waitFor();
    const blockedDuringRefresh = await select.isDisabled();
    delayedReview.resolve();
    await page.getByText('Showing 2 of 2 people').waitFor();
    await select.click();
    for (const id of ['127', '126'])
      await page.getByRole('checkbox', { name: 'Select Person ' + id }).check();
    const mark = page.getByRole('button', { name: 'Mark reviewed' });
    await mark.click();
    await page.getByText('Showing 1 of 1 person').waitFor();
    assert.equal(
      await page.getByRole('checkbox', { name: 'Select Person 126', checked: true }).count(),
      1,
    );
    await mark.click();
    await page.getByText('No people match the current filters.').waitFor();
    assert.deepEqual(reviewed.slice(5), [
      ['p127', true],
      ['p126', true],
      ['p126', true],
    ]);
    assert.equal(blockedDuringRefresh, true);
    for (const label of ['Unnamed', 'Needs review', 'Favorites', 'All']) {
      const request = page.waitForRequest((req) => req.url().includes('/api/media/persons?'));
      await page.locator('.groups').getByRole('button', { name: label, exact: true }).click();
      const params = new URL((await request).url()).searchParams;
      assert.equal(params.has('unidentified'), ['Unnamed', 'Needs review'].includes(label));
      assert.equal(params.get('qualityReview'), label === 'Needs review' ? 'unreviewed' : null);
      assert.equal(params.has('favoritesOnly'), label === 'Favorites');
    }

    // The Vault filter shows only those people, hides them, and is kept in the URL.
    const count = (text) => page.locator('.people-count', { hasText: text }).waitFor();
    const vaultFilter = page.getByRole('combobox', { name: 'Filter people by Vault' });
    await page.locator('summary[aria-controls="people-filter-panel"]').click();
    await vaultFilter.selectOption('only');
    await count('Showing 1 of 1 person');
    await page.waitForURL((url) => url.searchParams.get('vault') === 'only');
    await vaultFilter.selectOption('hide');
    await count('Showing 60 of 129 people');
    assert.equal(await cardBadge(0).getAttribute('title'), 'Some files are in the Vault');
    vaultLocked = true;
    await vaultFilter.selectOption('only');
    await page.getByText('Unlock the Vault to see the people in it.').waitFor();
    assert.equal(
      await page.getByRole('link', { name: 'Open Vault' }).getAttribute('href'),
      '/vault',
    );
    await page.getByRole('button', { name: 'Remove filter: Vault only' }).click();
    await count('Showing 60 of 130 people');
    await page.locator('summary[aria-controls="people-filter-panel"]').click();
    assert.equal(await page.locator('.persons-grid .person-card').count(), 60);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForFunction(
      () => document.querySelectorAll('.persons-grid .person-card').length >= 120,
    );

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Back to top' }).click();
    await page.waitForFunction(() => window.scrollY === 0);

    // Escape cancels a rename.
    await page.getByRole('button', { name: 'Rename Person 130' }).click();
    const nameInput = page.getByRole('textbox', { name: 'Name for Person 130' });
    await nameInput.waitFor();
    await nameInput.press('Escape');
    await nameInput.waitFor({ state: 'detached' });

    // The first card's ⋯ menu stays inside the workspace in both sidebar states.
    await page.evaluate(() => window.scrollTo(0, 0));
    const menu = page.locator('details.person-actions-menu').first();
    const panel = menu.locator('.control-panel-content');
    for (const expanded of ['true', 'false']) {
      const sidebarToggle = page.getByRole('button', { name: 'Toggle navigation' });
      if ((await sidebarToggle.getAttribute('aria-expanded')) !== expanded) {
        await sidebarToggle.click();
      }
      await menu.locator('summary').click();
      await panel.waitFor();
      await page.waitForFunction(() => {
        const bounds = document.querySelector('#main-content').getBoundingClientRect();
        const panelBounds = document
          .querySelector('details.person-actions-menu[open] .control-panel-content')
          ?.getBoundingClientRect();
        return (
          panelBounds &&
          panelBounds.left >= bounds.left &&
          panelBounds.right <= Math.min(bounds.right, document.documentElement.clientWidth) &&
          panelBounds.top >= 0 &&
          panelBounds.bottom <= document.documentElement.clientHeight
        );
      });
      // ...and sits against its own ⋯ trigger, below it or flipped above it.
      const [triggerBounds, panelBounds] = await Promise.all([
        menu.locator('summary').boundingBox(),
        panel.boundingBox(),
      ]);
      const gapBelow = panelBounds.y - (triggerBounds.y + triggerBounds.height);
      const gapAbove = triggerBounds.y - (panelBounds.y + panelBounds.height);
      assert.ok(
        Math.abs(gapBelow - 8) <= 1 || Math.abs(gapAbove - 8) <= 1,
        `panel should be 8px from its trigger (below ${gapBelow}, above ${gapAbove})`,
      );
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'hidden' });
    }

    // Scrolling the card out of view closes its menu instead of leaving the
    // fixed panel pinned over other cards.
    await menu.locator('summary').click();
    await panel.waitFor();
    await page.evaluate(() => window.scrollBy(0, document.documentElement.clientHeight * 2));
    await page.waitForFunction(() => !document.querySelector('details.person-actions-menu[open]'));
    await page.evaluate(() => window.scrollTo(0, 0));

    // The card's ⋯ menu closes on a click outside it.
    await menu.locator('summary').click();
    assert.equal(await menu.evaluate((node) => node.open), true);
    await page.getByRole('heading', { name: 'People', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('details.person-actions-menu[open]'));

    const emptyActions = page.locator('.empty-state-actions');
    await page.getByRole('searchbox', { name: 'Search people' }).fill('unmatched');
    await page.getByText('No people match the current filters.').waitFor();
    const clear = emptyActions.getByRole('button', { name: 'Clear filters' });
    assert.match((await clear.getAttribute('class')) || '', /primary-action/);
    await clear.press('Enter');
    await page.locator('.persons-grid .person-card').first().waitFor();
    assert.equal(new URL(page.url()).pathname, '/');

    ids = [];
    await page.goto(`${baseUrl}/?singles=show`);
    await emptyActions.getByRole('button', { name: 'Add media' }).press('Enter');
    await page.getByRole('dialog', { name: 'Add media' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/');
    await page.getByRole('button', { name: 'Close add media dialog' }).click();

    // "/" on a person page jumps to the People search.
    await page.goto(`${baseUrl}/person/p001`);
    await page.getByRole('heading', { name: 'Person 001' }).waitFor();
    await page.keyboard.press('/');
    await page.waitForURL(
      (url) => url.pathname === '/' && url.searchParams.get('focus') === 'search',
    );
    await page.waitForFunction(() => document.activeElement?.id === 'search');

    // Person page: bulk favorite reports the file that failed.
    await page.goto(`${baseUrl}/person/p001`);
    // Only the file that is in the Vault is marked.
    const fileBadge = (name) =>
      page.locator(`#person-media-grid .media-card[data-url$="${name}"] .vault-badge`);
    await fileBadge('b.jpg').waitFor();
    assert.equal(await fileBadge('b.jpg').getAttribute('title'), 'In the Vault');
    assert.equal(await fileBadge('a.jpg').count(), 0);
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.locator('#person-select-all').click();
    await page.getByRole('button', { name: '★ Favorite' }).click();
    await page.getByText('1 file(s) could not be favorited.').waitFor();

    // An unrecognised "Move to" name is cleared rather than left behind.
    await page.getByRole('button', { name: 'Review faces (1)' }).click();
    const move = page.getByRole('combobox', { name: 'Move this face to another person' });
    await move.fill('Nobody');
    await move.press('Enter');
    await page.waitForFunction(() => document.querySelector('.face-move-input')?.value === '');

    // Favorite is disabled while its request runs.
    const favorite = page.getByRole('button', { name: '☆ Favorite' });
    await favorite.click();
    await page.waitForFunction(() => document.querySelector('.favorite-btn')?.disabled === true);
    await page.getByRole('button', { name: '★ Favorited' }).waitFor();
    assert.equal(await page.locator('.favorite-btn').isDisabled(), false);

    // The person page's More actions panel has no positioning action, so it
    // hangs from its own trigger's right edge and stays inside the viewport.
    await page.getByText('More actions').click();
    await page.locator('.person-header-actions .control-panel-content').waitFor();
    const {
      trigger,
      panel: headerPanel,
      viewport,
    } = await page.evaluate(() => ({
      trigger: document
        .querySelector('.person-header-actions summary')
        .getBoundingClientRect()
        .toJSON(),
      panel: document
        .querySelector('.person-header-actions .control-panel-content')
        .getBoundingClientRect()
        .toJSON(),
      viewport: document.documentElement.clientWidth,
    }));
    assert.ok(
      headerPanel.left >= 0 && headerPanel.right <= viewport,
      `panel should fit the viewport (${headerPanel.left}–${headerPanel.right} of ${viewport})`,
    );
    assert.ok(
      Math.abs(headerPanel.right - trigger.right) <= 1,
      `panel should align with its trigger (${headerPanel.right} vs ${trigger.right})`,
    );
    assert.ok(
      Math.abs(headerPanel.top - trigger.bottom) <= 1,
      `panel should start under its trigger (${headerPanel.top} vs ${trigger.bottom})`,
    );

    const starts = [];
    await page.route('**/api/media/portraits**', (route) => {
      const start = route.request().method() === 'POST';
      if (start) starts.push(route.request().postDataJSON());
      return route.fulfill({
        json: {
          jobId: 'run1',
          running: start,
          state: start ? 'running' : 'complete',
          updated: start ? 0 : 1,
        },
      });
    });
    await page.getByRole('button', { name: 'Regenerate portrait', exact: true }).click();
    await page.getByText('Portrait regenerated.').waitFor();
    assert.deepEqual(starts, [{ personId: 'p001' }]);
    assert.match(
      await page.getByAltText('Detected face').first().getAttribute('src'),
      /portrait=run1/,
    );

    // A failed profile download is styled as an error.
    await page.getByRole('button', { name: 'Download profile media' }).click();
    await page
      .locator('.download-status.error')
      .getByText('tikwm unavailable', { exact: false })
      .waitFor();
  } finally {
    await context.close();
  }
}
module.exports = { runPeoplePolishScenarios };
