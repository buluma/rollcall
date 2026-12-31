'use strict';
/* global document, window */
const assert = require('assert');

const DAYS = [
  { createdAt: 1742040000, count: 10 },
  { createdAt: 1741780800, count: 250 },
  { createdAt: 1741435200, count: 5 },
];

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
    const dayKey = ({ createdAt }) => {
      const date = new Date(createdAt * 1000);
      return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    };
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
    await dayBox(0).focus();
    await page.keyboard.press('Space');
    assert.equal(await dayBox(0).getAttribute('aria-busy'), 'true');
    // Asking again while it loads changes nothing and keeps the focus.
    const asking = dayQueries.length;
    await page.keyboard.press('Space');
    assert.equal(await dayBox(0).evaluate((box) => box === document.activeElement), true);
    assert.equal(dayQueries.length, asking);
    await restart();
    const late = page.waitForResponse((response) => response.url().includes('day='));
    release();
    await late;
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
}

module.exports = { runLibrarySelectScenarios };
