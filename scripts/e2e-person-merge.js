'use strict';
/* global document */
const assert = require('assert');

// "Merge into…" must be a searchable input (a <select> of hundreds of people is
// unusable) and must show the face preview before merging, on both the person
// page and the People grid.
async function runPersonMergeScenarios(browser, signIn, baseUrl, webUrl) {
  const context = await browser.newContext();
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
    const faces = (id, count) =>
      Array.from({ length: count }, (_, i) => ({ id: `${id}-f${i}`, cropUrl: '/favicon.svg' }));
    const people = {
      p1: { id: 'p1', name: 'Alice', faces: faces('p1', 2), total: 4 },
      p2: { id: 'p2', name: 'Bob', faces: faces('p2', 13), total: 9 },
    };
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({
        json: { persons: Object.values(people).map(({ id, name }) => ({ id, name })) },
      }),
    );
    await page.route('**/api/media/persons?*', (route) =>
      route.fulfill({
        json: {
          persons: Object.values(people).map(({ id, name, faces: list }) => ({
            id,
            name,
            count: list.length,
          })),
          total: 2,
        },
      }),
    );
    await page.route('**/api/media/persons/p1/merge-suggestions', (route) =>
      route.fulfill({
        json: {
          suggestions: [
            { id: 'p2', name: 'Bob', faceUrl: '/favicon.svg', count: 13, confidence: 0.9 },
          ],
        },
      }),
    );
    const merges = [];
    await page.route(/\/api\/media\/persons\/p\d(\?|$)/, (route) => {
      const id = new URL(route.request().url()).pathname.split('/').pop();
      if (route.request().method() === 'PATCH') {
        merges.push({ id, body: route.request().postDataJSON() });
        return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({ json: { ...people[id], files: [], tags: [] } });
    });

    const dialog = page.getByRole('dialog', { name: 'Preview person merge' });

    // Person page: an empty field lists look-alikes with their cover, face
    // count and match, and the keyboard picks one.
    await page.goto(`${baseUrl}/person/p1`);
    await page.getByText('More actions').click();
    const mergeInput = page.getByRole('combobox', {
      name: 'Merge this person into another person',
    });
    const picker = page.getByRole('listbox', { name: 'Merge this person into another person' });
    await mergeInput.click();
    await picker.getByText('Looks similar').waitFor();
    const suggestion = picker.getByRole('option', { name: /Bob/ });
    await suggestion.getByText('13 faces · 90% alike').waitFor();
    assert.equal(await suggestion.locator('img').getAttribute('src'), '/favicon.svg');
    await mergeInput.press('Enter');
    await dialog.getByRole('heading', { name: 'Keep: Bob' }).waitFor();
    // Text typed right after cancelling stays: the browser sends the dialog's
    // close event later, and clearing the input then would wipe it.
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('dialog.merge-preview button')];
      button.find((item) => item.textContent.trim() === 'Cancel').click();
      const input = document.querySelector(
        'input[aria-label="Merge this person into another person"]',
      );
      input.value = 'typed';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForTimeout(250);
    assert.equal(await mergeInput.inputValue(), 'typed');

    // Typing narrows the list, and Escape closes only the list.
    await mergeInput.fill('Ali');
    await picker.getByText('No matching people.').waitFor();
    await mergeInput.fill('Bo');
    await picker.getByRole('option', { name: /Bob/ }).waitFor();
    await mergeInput.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    await page.locator('.person-header-actions .control-panel-content').waitFor();

    // Unmatched text is cleared without opening anything.
    await mergeInput.fill('Nobody');
    await mergeInput.press('Enter');
    await page.waitForFunction(
      () =>
        document.querySelector('input[aria-label="Merge this person into another person"]')
          ?.value === '',
    );
    assert.equal(await dialog.count(), 0);

    // A matching name opens the preview with both people's faces.
    await mergeInput.fill('Bob');
    await mergeInput.press('Enter');
    await dialog.getByRole('heading', { name: 'Keep: Bob' }).waitFor();
    await dialog.getByRole('heading', { name: 'Merge into target: Alice' }).waitFor();
    await dialog.getByText('Showing 12 of 13 faces.').waitFor();
    await dialog.getByText('the cover may change unless pinned', { exact: false }).waitFor();
    assert.equal(await dialog.getByRole('img').count(), 14);

    // Cancel merges nothing and clears the input.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await mergeInput.inputValue(), '');
    assert.equal(merges.length, 0);

    // Escape does the same.
    await mergeInput.fill('Bob');
    await mergeInput.press('Enter');
    await dialog.getByRole('heading', { name: 'Keep: Bob' }).waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await mergeInput.inputValue(), '');
    assert.equal(merges.length, 0);

    // Confirm merges into the chosen person and opens them.
    await mergeInput.fill('Bob');
    await mergeInput.press('Enter');
    await dialog.getByRole('button', { name: 'Confirm merge' }).click();
    await page.waitForURL((url) => url.pathname === '/person/p2');
    assert.deepEqual(merges, [{ id: 'p1', body: { mergeInto: 'p2' } }]);

    // People grid: the list opens over the card menu instead of being clipped
    // by it, and a clicked person is the one the preview merges into.
    await page.goto(`${baseUrl}/`);
    await page.locator('summary[aria-label="More actions for Alice"]').click();
    const cardInput = page.getByRole('combobox', { name: 'Merge Alice into another person' });
    await cardInput.fill('b');
    const cardOption = page
      .getByRole('listbox', { name: 'Merge Alice into another person' })
      .getByRole('option', { name: /Bob/ });
    await cardOption.click();
    assert.equal(await cardInput.inputValue(), 'Bob');
    await page
      .locator('.person-card', { hasText: 'Alice' })
      .getByRole('button', { name: 'Preview merge' })
      .click();
    await dialog.getByText('Showing 12 of 13 faces.').waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'hidden' });

    // Typing a full name without picking still works. Cancelling the preview
    // was a click outside the card menu, so reopen it.
    await page.locator('summary[aria-label="More actions for Alice"]').click();
    await page
      .locator('.person-card', { hasText: 'Alice' })
      .getByPlaceholder('Choose a person')
      .fill('Bob');
    // Escape closes the list over the button, not the card menu.
    await cardInput.press('Escape');
    await page
      .locator('.person-card', { hasText: 'Alice' })
      .getByRole('button', { name: 'Preview merge' })
      .click();
    await dialog.getByText('Showing 12 of 13 faces.').waitFor();
    await dialog.getByRole('button', { name: 'Confirm merge' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(merges[1], { id: 'p1', body: { mergeInto: 'p2' } });
  } finally {
    await context.close();
  }
}
module.exports = { runPersonMergeScenarios };
