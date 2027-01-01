'use strict';
/* global window */
const assert = require('assert');

const PEOPLE = [
  { id: 'p1', name: '@amy', faceUrl: null, count: 9 },
  { id: 'p2', name: '@bob', faceUrl: null, count: 5 },
  { id: 'p3', name: '@cat', faceUrl: null, count: 2 },
];
// Who is in each file.
const SHOWN = [['p1', 'p2'], ['p1'], ['p2'], ['p1', 'p2', 'p3'], []];

// The Library filtered by several people at once (RC-195).
async function runPeopleFilterScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    await signIn(context);
    const page = await context.newPage();
    const asked = [];
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: PEOPLE } }),
    );
    await page.route('**/api/media/media-list?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (!params.has('gallery')) return route.continue();
      const wanted = params.getAll('person');
      asked.push(wanted);
      const files = SHOWN.map((ids, i) => ({
        url: `/media-files/first.jpg?i=${i}`,
        type: 'image',
        createdAt: 1742040000,
        people: PEOPLE.filter(({ id }) => ids.includes(id)),
      })).filter(({ people }) =>
        wanted.every((id) => people.some((person) => [person.id, person.name].includes(id))),
      );
      return route.fulfill({
        json: {
          files,
          total: files.length,
          typeCounts: { image: files.length, video: 0 },
          ...(params.has('timeZone') && { months: [], dayCounts: {} }),
        },
      });
    });

    const cards = page.locator('#media-grid .media-card');
    const shows = async (count) => {
      await page.getByText(`Showing ${count} ·`).waitFor();
      assert.equal(await cards.count(), count);
    };
    const pills = async () =>
      (await page.locator('#library-active-filters .active-filter-pill').allTextContents()).map(
        (text) => text.replace('×', ''),
      );
    const picker = page.getByRole('combobox', { name: 'Filter by person' });
    const add = async (typed, name) => {
      await picker.fill(typed);
      await page.getByRole('option', { name }).click();
    };

    await page.goto(`${baseUrl}/library?sort=date-desc`);
    await shows(5);
    if (await page.locator('#library-panel-0').isHidden())
      await page.locator('summary', { hasText: /^Filters/ }).click();
    await add('am', '@amy');
    await shows(3);
    assert.equal(await picker.inputValue(), '', 'the field is ready for the next person');
    await add('bob', '@bob');
    await shows(2);
    assert.deepEqual(await pills(), ['@amy', '@bob']);
    await page.waitForURL((url) => url.searchParams.getAll('person').join() === 'p1,p2');
    // Someone already chosen is not offered again.
    await picker.fill('amy');
    await page.getByText('No matching people.').waitFor();
    await picker.fill('');

    // The address holds all of them, also for someone else.
    await page.reload();
    await shows(2);
    assert.deepEqual(await pills(), ['@amy', '@bob']);
    assert.deepEqual(asked.at(-1), ['p1', 'p2']);

    // A face on a card adds that person, and takes them out again.
    const face = (name) => cards.last().getByRole('button', { name: `Filter by ${name}` });
    assert.equal(await face('@amy').getAttribute('aria-pressed'), 'true');
    await face('@cat').click();
    await shows(1);
    assert.deepEqual(await pills(), ['@amy', '@bob', '@cat']);
    await face('@amy').click();
    await shows(1);
    assert.deepEqual(await pills(), ['@bob', '@cat']);

    // Each pill takes out its own person; the back button is not needed.
    await page.getByRole('button', { name: 'Remove filter: @cat' }).click();
    await shows(3);
    await page.getByRole('button', { name: 'Clear all' }).click();
    await shows(5);
    await page.waitForURL((url) => !url.searchParams.has('person'));

    // Links with one person keep working, and so does a filter remembered by
    // the version that held only one.
    await page.goto(`${baseUrl}/library?person=p3`);
    await shows(1);
    assert.deepEqual(await pills(), ['@cat']);
    await page.evaluate(() => {
      const key = 'rollcall-browse-context-v1';
      const saved = JSON.parse(window.sessionStorage.getItem(key));
      window.sessionStorage.setItem(key, JSON.stringify({ ...saved, libraryPerson: 'p2' }));
      // Leaving the page writes the filters again, so that has to be skipped once.
      window.Storage.prototype.setItem = () => {};
    });
    await page.goto(`${baseUrl}/library`);
    await shows(3);
    assert.deepEqual(await pills(), ['@bob']);

    // Favorites drops only the person it no longer knows.
    await page.goto(`${baseUrl}/favorites?person=p1&person=Nobody&person=%40bob`);
    await shows(2);
    assert.deepEqual(await pills(), ['@amy', '@bob']);
    await page.waitForURL((url) => url.searchParams.getAll('person').join() === 'p1,@bob');
  } finally {
    await context.close();
  }
}

module.exports = { runPeopleFilterScenarios };
