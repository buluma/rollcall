'use strict';
const assert = require('assert');
async function runPaletteScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({ json: { persons: [{ id: 'p1', name: 'Alice' }] } }),
    );
    await page.route('**/api/media/tags', (route) =>
      route.fulfill({ json: { tags: [{ tag: 'sunset', count: 3 }] } }),
    );
    await page.goto(`${baseUrl}/maintenance`);
    await page.getByRole('button', { name: /Search Rollcall/ }).waitFor();
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await palette.waitFor();
    const input = palette.getByRole('combobox');
    await input.fill('alice');
    await palette.getByRole('option', { name: 'Alice Person' }).waitFor();
    await input.fill('sunset');
    await palette.getByRole('option', { name: 'sunset 3 files' }).waitFor();
    await input.fill('maintenance');
    await page.keyboard.press('Enter');
    await palette.waitFor({ state: 'hidden' });
    assert.equal(new URL(page.url()).pathname, '/maintenance');
    await page.getByRole('button', { name: /Search Rollcall/ }).click();
    await palette.waitFor();
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'hidden' });
    await page.keyboard.press('?');
    const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await help.waitFor();
    await page.keyboard.press('Escape');
    await help.waitFor({ state: 'hidden' });
    await page.goto(`${baseUrl}/library?collection=missing`);
    await page.getByText('This smart album is unavailable.').waitFor();
    await page.keyboard.press('Control+k');
    await input.fill('sunset');
    await palette.getByRole('option', { name: 'sunset 3 files' }).click();
    await page.waitForURL(`${baseUrl}/library?tag=sunset`);
    await page
      .locator('#library-active-filters')
      .getByText(/sunset/)
      .waitFor();
    await page.goto(`${baseUrl}/library`);
    await page.locator('#photo-search').waitFor();
    await page.keyboard.press('/');
    assert.equal(
      await page
        .locator('#photo-search')
        .evaluate((node) => node === node.ownerDocument.activeElement),
      true,
    );
  } finally {
    await context.close();
  }
}
module.exports = { runPaletteScenarios };
