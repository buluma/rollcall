'use strict';
/* global window */
const assert = require('assert');

// RC-164: a person page lists who else has a face in the same files, opens
// those files, and drops the list at once when the Vault is locked.
async function runSeenTogetherScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const faces = [{ id: 'f1', cropUrl: '/favicon.svg' }];
    await page.route(/\/api\/media\/persons\/p1(\?|$)/, (route) =>
      route.fulfill({ json: { id: 'p1', name: 'Alice', faces, files: [], total: 0, tags: [] } }),
    );
    const other = (i, count) => ({
      id: `o${i}`,
      name: `Other ${i}`,
      faceUrl: '/favicon.svg',
      count,
      files: Array.from({ length: count }, (_, n) => ({
        url: `/media-files/shared-${i}-${n}.jpg`,
        type: 'image',
      })),
    });
    let people = [other(1, 3), ...Array.from({ length: 9 }, (_, i) => other(i + 2, 1))];
    let status = 200;
    await page.route('**/api/media/persons/p1/seen-with', (route) =>
      route.fulfill({ status, json: { people, total: people.length } }),
    );
    await page.goto(`${baseUrl}/person/p1`);
    const list = page.getByRole('region', { name: 'In the same photos and videos' });
    await list.getByRole('link', { name: 'Other 1', exact: true }).waitFor();
    assert.equal(
      await list.getByRole('link', { name: 'Other 1', exact: true }).getAttribute('href'),
      '/person/o1',
    );
    assert.equal(await list.getByRole('listitem').count(), 8);
    await list.getByRole('button', { name: 'Show all 10' }).click();
    assert.equal(await list.getByRole('listitem').count(), 10);

    await list.getByRole('button', { name: 'Show 3 files with Other 1' }).click();
    await page.locator('.lightbox img[src*="shared-1-0"]').first().waitFor();
    await page.keyboard.press('ArrowRight');
    await page.locator('.lightbox img[src*="shared-1-1"]').first().waitFor();
    await page.keyboard.press('Escape');

    // Locking the Vault: the list goes, and comes back with who is left.
    people = [other(2, 1)];
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
    await list.getByRole('link', { name: 'Other 1', exact: true }).waitFor({ state: 'detached' });
    await list.getByRole('link', { name: 'Other 2', exact: true }).waitFor();

    // Without anyone, or when the list fails, the page is just without it.
    people = [];
    await page.reload();
    await page.getByRole('heading', { name: 'Alice' }).waitFor();
    await page.waitForTimeout(300);
    assert.equal(await list.count(), 0);
    status = 500;
    await page.reload();
    await page.getByRole('heading', { name: 'Alice' }).waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.getByRole('alert').count(), 0);
  } finally {
    await context.close();
  }
}
module.exports = { runSeenTogetherScenarios };
