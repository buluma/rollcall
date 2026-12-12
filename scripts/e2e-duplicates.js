'use strict';
/* global document */

const assert = require('node:assert/strict');

async function runDuplicatesScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const exact = [
      { url: '/media-files/first.jpg', type: 'image', matchType: 'exact', similarity: 100 },
      {
        url: '/media-files/second%20copy.jpg',
        size: 2048,
        type: 'image',
        matchType: 'exact',
        similarity: 100,
      },
    ];
    const visual = [
      { url: '/media-files/visual-a.jpg', type: 'image', similarity: 91 },
      { url: '/media-files/visual-b.jpg', type: 'image', similarity: 89 },
    ];
    await page.route('**/api/media/duplicates/status', (route) =>
      route.fulfill({
        json: {
          state: 'complete',
          total: 4,
          scannedAt: 'fixture',
          groups: [
            { id: 'exact', files: exact },
            { id: 'visual', files: visual },
          ],
        },
      }),
    );
    let submitted;
    await page.route('**/api/media/batch', async (route) => {
      assert.equal(route.request().method(), 'DELETE');
      submitted = route.request().postDataJSON();
      await route.fulfill({
        json: {
          ok: true,
          deleted: 1,
          total: 2,
          results: [
            { url: exact[1].url, ok: false, error: 'unlink failed', status: 500 },
            { url: visual[1].url, ok: true, rel: 'visual-b.jpg' },
          ],
        },
      });
    });
    await page.goto(`${baseUrl}/?tab=duplicates`);
    await page.waitForURL(/\/duplicates/);
    const exactGroup = page.locator('.dup-group').filter({ hasText: 'Exact duplicates' });
    const visualGroup = page.locator('.dup-group').filter({ hasText: 'Possible duplicates' });
    await exactGroup.waitFor();
    assert.equal(await exactGroup.locator('input:checked').count(), 1);
    assert.equal(await visualGroup.locator('input:checked').count(), 0);
    assert.equal(await exactGroup.getByText('Keeping 1 · Marked for deletion 1').count(), 1);
    assert.equal(await visualGroup.getByText('Keeping 2 · Marked for deletion 0').count(), 1);
    const secondCard = exactGroup.locator('article').nth(1);
    assert.equal(await secondCard.getByText('second copy.jpg', { exact: true }).count(), 1);
    assert.equal(await secondCard.getByText('2.0 KB', { exact: true }).count(), 1);
    assert.equal(await secondCard.getByText('Marked for deletion', { exact: true }).count(), 1);
    const visualCopy = visualGroup.getByRole('checkbox').nth(1);
    await visualCopy.check();
    await exactGroup.getByRole('button', { name: 'Keep this one' }).nth(1).click();
    await secondCard.getByText('Keeping', { exact: true }).waitFor();
    await visualGroup.getByText('Keeping 1 · Marked for deletion 1').waitFor();
    // Wait for the re-rendered checked state rather than reading it once after the click.
    await page.waitForFunction(
      ([first, second, visualB]) => {
        const box = (url) =>
          document.querySelector(`input[aria-label="Select ${url} for deletion"]`);
        return (
          box(first)?.checked === true &&
          box(second)?.checked === false &&
          box(visualB)?.checked === true
        );
      },
      [exact[0].url, exact[1].url, visual[1].url],
    );
    await exactGroup.getByRole('button', { name: 'Keep this one' }).first().click();
    // A file checked and then unchecked must stay out of the batch request.
    const visualOriginal = visualGroup.getByRole('checkbox').first();
    await visualOriginal.check();
    await visualOriginal.uncheck();
    page.once('dialog', (dialog) => dialog.dismiss());
    await page.getByRole('button', { name: 'Delete selected' }).click();
    assert.equal(submitted, undefined);
    assert.equal(await page.locator('.dup-group article').count(), 4);
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Delete selected' }).click();
    await page.getByRole('alert').filter({ hasText: '1 file could not be deleted' }).waitFor();
    assert.deepEqual(submitted.urls.toSorted(), [exact[1].url, visual[1].url].toSorted());
    assert.equal(submitted.urls.includes(visual[0].url), false);
    assert.equal(await exactGroup.getByRole('checkbox').nth(1).isChecked(), true);
    assert.equal(await visualCopy.count(), 0);
    assert.equal(await page.locator('.dup-group input:checked').count(), 1);
    await page.route('**/api/media/reverse-search', (route) =>
      route.fulfill({
        json: {
          matches: [
            { sourceUrl: 'https://example.com/post', evidence: [{ kind: 'face', score: 0.8 }] },
          ],
          indexedCount: 1,
        },
      }),
    );
    await page
      .locator('input[name="image"]')
      .first()
      .setInputFiles({ name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from('fixture') });
    await page.getByRole('button', { name: 'Search images' }).click();
    await page.getByText('Possible face match: 80% similarity').waitFor();
    assert.equal(await page.getByRole('link', { name: 'https://example.com/post' }).count(), 1);
  } finally {
    await context.close();
  }
}

module.exports = { runDuplicatesScenarios };
