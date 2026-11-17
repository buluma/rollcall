'use strict';
/* global window */
const assert = require('assert');
async function runMigrationGapScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const faces = [
      { id: 'face-1', cropUrl: '/face-1.jpg' },
      { id: 'face-2', cropUrl: '/face-2.jpg' },
    ];
    let personLoads = 0;
    await page.route('**/api/media/persons/p1?*', (route) => {
      personLoads++;
      return route.fulfill({
        json: { id: 'p1', name: 'Alice', faces, files: [], total: 0, tags: [] },
      });
    });
    await page.route('**/api/media/persons-names', (route) =>
      route.fulfill({
        json: {
          persons: [
            { id: 'p1', name: 'Alice' },
            { id: 'p2', name: 'Bob' },
          ],
        },
      }),
    );
    await page.goto(`${baseUrl}/person/p1`);
    await page.getByRole('button', { name: 'Review 2 detected faces' }).click();
    await page.keyboard.press('j');
    assert.equal(
      await page
        .locator('.face-review-card')
        .nth(1)
        .evaluate((node) => node === node.ownerDocument.activeElement),
      true,
    );
    await page.keyboard.press('x');
    await page.getByText('1 face(s) selected').waitFor();
    await page.keyboard.press('m');
    assert.equal(
      await page
        .locator('.face-move-input')
        .nth(1)
        .evaluate((node) => node === node.ownerDocument.activeElement),
      true,
    );
    await page.locator('.face-review-card').nth(1).focus();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByText('1 face(s) selected').count(), 0);
    const before = personLoads;
    const refreshed = page.waitForResponse((response) =>
      response.url().includes('/api/media/persons/p1?'),
    );
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    await refreshed;
    assert.ok(personLoads > before);
    await page.goto(`${baseUrl}/index.html?tab=photos&addMedia=1`);
    await page.waitForURL(/\/library/);
    await page.getByRole('dialog', { name: 'Add media' }).waitFor();
    await page.waitForURL((url) => !url.searchParams.has('addMedia'));
    assert.equal(new URL(page.url()).searchParams.has('addMedia'), false);
  } finally {
    await context.close();
  }
}
module.exports = { runMigrationGapScenarios };
