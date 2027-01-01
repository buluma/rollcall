'use strict';
/* global document, window */
const assert = require('assert');

const DAYS = [
  { createdAt: 1742040000, count: 10 },
  { createdAt: 1741780800, count: 250 },
  { createdAt: 1741435200, count: 5 },
];

const dayKey = ({ createdAt }) => {
  const date = new Date(createdAt * 1000);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
};

// Selecting ranges and whole days (RC-194) in the gallery of the Library and
// the Vault: with Shift, by dragging, through a day header and by keyboard.
async function runLibrarySelectScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    await signIn(context);
    const page = await context.newPage();
    let files = DAYS.flatMap(({ createdAt, count }, day) =>
      Array.from({ length: count }, (_, i) => ({
        url: `/media-files/first.jpg?d=${day}&i=${i}`,
        type: 'image',
        createdAt,
      })),
    );
    const dayQueries = [];
    let holdDay;
    await page.route('**/api/media/media-list?*', async (route) => {
      const params = new URL(route.request().url()).searchParams;
      if (!params.has('gallery')) return route.continue();
      const day = params.get('day');
      if (day) {
        dayQueries.push(params);
        await holdDay;
      }
      const offset = Number(params.get('offset'));
      const matching = day ? files.filter((file) => dayKey(file) === day) : files;
      const dayCounts = {};
      for (const file of matching) dayCounts[dayKey(file)] = (dayCounts[dayKey(file)] || 0) + 1;
      return route.fulfill({
        json: {
          files: matching.slice(offset, offset + Number(params.get('limit'))),
          total: matching.length,
          typeCounts: { image: matching.length, video: 0 },
          ...(params.has('timeZone') && {
            months: [{ createdAt: DAYS[0].createdAt, offset: 0 }],
            dayCounts,
          }),
        },
      });
    });

    const card = (day, i) =>
      page.locator(`.media-card[data-url="/media-files/first.jpg?d=${day}&i=${i}"]`);
    const thumb = (day, i) => card(day, i).locator('.media-thumb');
    const middle = async (day, i) => {
      const box = await thumb(day, i).boundingBox();
      return [box.x + box.width / 2, box.y + box.height / 2];
    };
    const count = page.locator('#media-bulk-count');
    const selected = (n) => count.getByText(`${n} selected`, { exact: true }).waitFor();
    const toggle = page.locator('#media-select-toggle');
    const restart = async () => {
      await toggle.click();
      await toggle.click();
      await selected(0);
    };

    await page.goto(`${baseUrl}/library?sort=date-desc`);
    await thumb(0, 0).waitFor();
    assert.equal(await page.locator('.media-date-header input').count(), 0);
    await toggle.click();
    await selected(0);
    await page.getByText('Tick a date for its whole day.', { exact: false }).waitFor();

    // Shift fills in everything between two files, also across a day header,
    // and the first tick does not push the cards down.
    const before = await thumb(0, 0).boundingBox();
    await thumb(0, 1).click();
    await selected(1);
    assert.equal((await thumb(0, 0).boundingBox()).y, before.y, 'ticking keeps the cards in place');
    await thumb(0, 4).click({ modifiers: ['Shift'] });
    await selected(4);
    const boxes = (day, i) => card(day, i).getByRole('checkbox');
    await boxes(1, 1).click({ modifiers: ['Shift'] });
    await selected(11);
    // A range ending on a file that is already selected keeps it ticked.
    await boxes(0, 1).click({ modifiers: ['Shift'] });
    await selected(11);
    assert.equal(await boxes(0, 1).isChecked(), true);
    // Without Shift a click still changes only that file.
    await thumb(0, 2).click();
    await selected(10);

    // The same from the keyboard.
    await restart();
    await thumb(0, 6).focus();
    await page.keyboard.press('Space');
    await thumb(0, 3).focus();
    await page.keyboard.press('Shift+Space');
    await selected(4);

    // Dragging follows the pointer both ways and ends without a click.
    await restart();
    await page.mouse.move(...(await middle(0, 0)));
    await page.mouse.down();
    await page.mouse.move(...(await middle(0, 3)), { steps: 5 });
    await selected(4);
    await page.mouse.move(...(await middle(0, 1)), { steps: 3 });
    await selected(2);
    await page.mouse.move(...(await middle(0, 0)), { steps: 3 });
    await selected(1);
    await page.mouse.up();
    await page.mouse.move(...(await middle(0, 2)));
    await selected(1);
    assert.equal(await page.locator('.lightbox:not([hidden])').count(), 0);
    // The wheel keeps working during a drag, and the range grows with it.
    await page.mouse.down();
    await page.mouse.move(...(await middle(0, 3)), { steps: 3 });
    await selected(3);
    await page.mouse.wheel(0, 500);
    await page.waitForFunction(() => window.scrollY > 300);
    await page.waitForFunction(
      () => parseInt(document.getElementById('media-bulk-count').textContent, 10) > 5,
    );
    await page.mouse.up();
    await page.evaluate(() => window.scrollTo(0, 0));
    // From a selected file, dragging clears.
    await restart();
    await thumb(0, 0).click();
    await thumb(0, 4).click({ modifiers: ['Shift'] });
    await page.mouse.move(...(await middle(0, 1)));
    await page.mouse.down();
    await page.mouse.move(...(await middle(0, 3)), { steps: 5 });
    await page.mouse.up();
    await selected(2);

    // A day that is on screen in full needs no request.
    await restart();
    const dayBox = (n) => page.locator('.media-date-header input').nth(n);
    await dayBox(0).click();
    await selected(10);
    assert.equal(await dayBox(0).isChecked(), true);
    assert.equal(dayQueries.length, 0);
    await thumb(0, 0).click();
    await selected(9);
    const mixed = () => dayBox(0).evaluate((box) => [box.checked, box.indeterminate]);
    assert.deepEqual(await mixed(), [false, true]);
    await dayBox(0).focus();
    await page.keyboard.press('Space');
    await selected(10);
    await page.keyboard.press('Space');
    await selected(0);
    assert.deepEqual(await mixed(), [false, false]);

    // One that runs past the loaded files is fetched, with the same filters.
    await dayBox(1).click();
    await selected(250);
    assert.equal(await dayBox(1).isChecked(), true);
    assert.deepEqual(
      dayQueries.map((params) => [params.get('day'), params.get('offset'), params.get('vault')]),
      [
        [dayKey(DAYS[1]), '0', 'unvaulted'],
        [dayKey(DAYS[1]), '200', 'unvaulted'],
      ],
    );

    // Everything selected is deleted, and what could not be stays selected
    // even when it is not on the first page.
    let asked;
    page.on('dialog', (dialog) => {
      asked = dialog.message();
      return dialog.accept();
    });
    const failed = '/media-files/first.jpg?d=1&i=249';
    let deleted;
    await page.route('**/api/media/batch', (route) => {
      deleted = route.request().postDataJSON().urls;
      files = files.filter(({ url }) => url === failed || !deleted.includes(url));
      return route.fulfill({
        json: { ok: true, results: deleted.map((url) => ({ url, ok: url !== failed })) },
      });
    });
    await page.locator('#media-bulk-delete').click();
    await selected(1);
    assert.match(asked, /^Delete 250 files\?/);
    assert.equal(deleted.length, 250);
    await page.getByText('1 file(s) could not be deleted and remain selected.').waitFor();

    // A day that arrives after selecting was cancelled is not selected.
    files = DAYS.flatMap(({ createdAt }, day) =>
      Array.from({ length: 90 }, (_, i) => ({
        url: `/media-files/first.jpg?d=${day}&i=${i}`,
        type: 'image',
        createdAt,
      })),
    );
    await page.reload();
    await thumb(0, 0).waitFor();
    await toggle.click();
    let release;
    holdDay = new Promise((resolve) => (release = resolve));
    const asking = dayQueries.length + 1;
    await dayBox(0).focus();
    await page.keyboard.press('Space');
    assert.equal(await dayBox(0).getAttribute('aria-busy'), 'true');
    // Asking again while it loads changes nothing and keeps the focus.
    await page.keyboard.press('Space');
    assert.equal(await dayBox(0).evaluate((box) => box === document.activeElement), true);
    await restart();
    const late = page.waitForResponse((response) => response.url().includes('day='));
    release();
    await late;
    // Counted only now: a request can get here later than the box turns busy.
    assert.equal(dayQueries.length, asking);
    assert.equal(await dayBox(0).getAttribute('aria-busy'), 'false');
    await selected(0);

    // Failing to fetch says so and leaves the box empty.
    await page.route('**/api/media/media-list?*day=*', (route) =>
      route.fulfill({ status: 500, json: { error: 'disk asleep' } }),
    );
    await dayBox(0).click();
    await page.getByRole('alert').getByText('disk asleep', { exact: false }).waitFor();
    assert.deepEqual(await mixed(), [false, false]);
    await selected(0);
    await page.unroute('**/api/media/media-list?*day=*');

    // Locking the Vault drops the selection with the files.
    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: true } }),
    );
    await page.route('**/api/vault/lock', (route) => route.fulfill({ json: { unlocked: false } }));
    await page.goto(`${baseUrl}/vault`);
    await thumb(0, 0).waitFor();
    await toggle.click();
    await dayBox(0).click();
    await selected(90);
    assert.equal(dayQueries.at(-1).get('vault'), 'vaulted');
    await page.getByRole('button', { name: 'Lock Vault' }).click();
    await page.getByRole('heading', { name: 'Vault locked' }).waitFor();
    assert.equal(await page.locator('#media-bulk-bar').count(), 0);
  } finally {
    await context.close();
  }
  for (const scenario of [
    dayArrivesDuringDrag,
    dayShrinksWhileSelecting,
    monthJumpClearsTheBar,
    listChangesWhileSelecting,
    undatedFileInsideDay,
    starsInGroups,
  ]) {
    const ownContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      await signIn(ownContext);
      await scenario(await openGallery(await ownContext.newPage(), baseUrl));
    } finally {
      await ownContext.close();
    }
  }
}

const MARCH = 1742040000;
const JANUARY = 1736942400;
const filesOf = (name, createdAt, count) =>
  Array.from({ length: count }, (_, i) => ({
    url: `/media-files/first.jpg?${name}=${i}`,
    type: 'image',
    createdAt,
  }));

// A Library in select mode over `server.files`. `server.hold` delays the
// answers it returns a promise for, and `server.gone` lists files that were
// removed after the page loaded, so only a day that is fetched misses them.
async function openGallery(page, baseUrl) {
  const server = { files: [], gone: [], hold: () => null };
  await page.route('**/api/media/media-list?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has('gallery')) return route.continue();
    await server.hold(params);
    const day = params.get('day');
    const type = params.get('type');
    const matching = server.files.filter(
      (file) =>
        (!type || file.type === type) &&
        (!day || (dayKey(file) === day && !server.gone.includes(file.url))),
    );
    const dayCounts = {};
    const months = new Map();
    matching.forEach((file, offset) => {
      if (!file.createdAt) return;
      const key = dayKey(file);
      dayCounts[key] = (dayCounts[key] || 0) + 1;
      const month = key.slice(0, key.lastIndexOf('-'));
      if (!months.has(month)) months.set(month, { createdAt: file.createdAt, offset });
    });
    const offset = Number(params.get('offset'));
    return route.fulfill({
      json: {
        files: matching.slice(offset, offset + Number(params.get('limit'))),
        total: matching.length,
        ...(params.has('timeZone') && { months: [...months.values()], dayCounts }),
      },
    });
  });
  const thumb = (name, i) =>
    page.locator(`.media-card[data-url="/media-files/first.jpg?${name}=${i}"] .media-thumb`);
  const selected = (n) =>
    page.locator('#media-bulk-count').getByText(`${n} selected`, { exact: true }).waitFor();
  return {
    page,
    server,
    thumb,
    selected,
    days: page.locator('.media-date-header'),
    async open(files) {
      server.files = files;
      await page.goto(`${baseUrl}/library?sort=date-desc`);
      await page.locator('#media-grid .media-card').first().waitFor();
      await page.locator('#media-select-toggle').click();
      await selected(0);
    },
    async hover(name, i) {
      const box = await thumb(name, i).boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    },
  };
}

// A day that finishes loading during a drag joins the selection for good.
async function dayArrivesDuringDrag({ page, server, open, thumb, days, selected, hover }) {
  // One row, so that the next day is in view too.
  await open([...filesOf('a', MARCH, 4), ...filesOf('b', JANUARY, 90)]);
  await thumb('b', 0).waitFor();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  server.hold = (params) => params.has('day') && held;
  await days.nth(1).getByRole('checkbox').click();
  await hover('a', 0);
  await page.mouse.down();
  await hover('a', 2);
  await selected(3);
  release();
  await selected(93);
  await hover('a', 3);
  await selected(94);
  await page.mouse.up();
}

// A day that lost files elsewhere is still fully selected, and says so.
async function dayShrinksWhileSelecting({ server, open, days, selected }) {
  await open(filesOf('a', MARCH, 90));
  server.gone = server.files.slice(-3).map(({ url }) => url);
  const box = days.first().getByRole('checkbox');
  await box.click();
  await selected(87);
  await days.first().getByText('87 items', { exact: true }).waitFor();
  assert.deepEqual(await box.evaluate((input) => [input.checked, input.indeterminate]), [
    true,
    false,
  ]);
}

// The bar sticks to the top while selecting. The day a month starts with must
// come out below it, whether the month was loaded already or not.
async function monthJumpClearsTheBar({ page, open, days }) {
  for (const march of [10, 100]) {
    await open([...filesOf('a', MARCH, march), ...filesOf('b', JANUARY, 90)]);
    const january = page
      .getByRole('navigation', { name: 'Library months' })
      .getByRole('button', { name: 'January 2025' });
    await january.click();
    await page.waitForFunction(() => window.scrollY > 0);
    const header = days.filter({ hasText: 'Jan 15, 2025' });
    await header.waitFor();
    await page.locator('#media-grid[aria-busy=false]').waitFor();
    const bar = await page.locator('#media-bulk-bar').boundingBox();
    const top = (await header.boundingBox()).y;
    assert.ok(top >= bar.y + bar.height, `day at ${top}, bar until ${bar.y + bar.height}`);
    assert.ok(top < bar.y + bar.height + 40, `day at ${top} is right below the bar`);
    // The mark follows the scrolling a frame later.
    await january.and(page.locator('[aria-current=date]')).waitFor();
  }
}

// The old cards stay in view until a new filter has loaded; ticking them then
// must not select files that are about to disappear.
async function listChangesWhileSelecting({ page, server, open, thumb, days, selected, hover }) {
  await open([
    ...filesOf('a', MARCH, 10),
    ...filesOf('v', JANUARY, 1).map((file) => ({ ...file, type: 'video' })),
  ]);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  server.hold = (params) => params.get('type') === 'video' && held;
  await page.getByRole('button', { name: 'Videos', exact: true }).click();
  await page.locator('#media-grid[aria-busy=true]').waitFor();
  const box = days.first().getByRole('checkbox');
  await box.click();
  await thumb('a', 1).click();
  await hover('a', 2);
  await page.mouse.down();
  await hover('a', 3);
  await page.mouse.up();
  assert.equal(await box.isChecked(), false);
  release();
  await thumb('v', 0).waitFor();
  await selected(0);
}

// A file without a post date is listed by when it arrived, which can be in the
// middle of a day. That day keeps its one header.
async function undatedFileInsideDay({ open, thumb, days }) {
  const [first, second] = filesOf('a', MARCH, 2);
  await open([first, { url: '/media-files/first.jpg?none=0', type: 'image' }, second]);
  await thumb('a', 1).waitFor();
  assert.equal(await days.count(), 1);
  await days.getByText('2 items', { exact: true }).waitFor();
}

// Starring many files goes in small groups, and those that failed stay
// selected to try again.
async function starsInGroups({ page, open, thumb, days, selected }) {
  await open(filesOf('a', MARCH, 23));
  const refused = '/media-files/first.jpg?a=20';
  let refuse = true;
  let running = 0;
  let most = 0;
  const asked = [];
  await page.route('**/api/media/favorites', async (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { favorites: [] } });
    const { url } = route.request().postDataJSON();
    asked.push(url);
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running--;
    return refuse && url === refused
      ? route.fulfill({ status: 500, json: { error: 'busy' } })
      : route.fulfill({ json: { favorited: true } });
  });
  await days.first().getByRole('checkbox').click();
  await selected(23);
  const star = page.locator('#media-bulk-favorite');
  await star.click();
  await selected(1);
  assert.equal(new Set(asked).size, 23);
  assert.ok(most <= 5, `${most} requests at once`);
  await page.getByText('1 file(s) could not be favorited and remain selected.').waitFor();
  refuse = false;
  await star.click();
  await page.locator('#media-bulk-bar').waitFor({ state: 'detached' });
  assert.equal(asked.length, 24);
  await thumb('a', 0).waitFor();
}

module.exports = { runLibrarySelectScenarios };
