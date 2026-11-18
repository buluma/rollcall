'use strict';
/* global document */
const assert = require('assert');

// Rejecting face detections is permanent, so the person page must warn that
// it can't be undone, never send a second batch while one is in flight, keep
// failed faces marked for a retry, and offer a one-click reject per face.
async function runFaceRejectScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const faces = ['f1', 'f2', 'f3'].map((id) => ({ id, cropUrl: '/favicon.svg' }));
    await page.route(/\/api\/media\/persons\/p1(\?|$)/, (route) =>
      route.fulfill({
        json: { id: 'p1', name: 'Alice', faces, files: [], total: 0, tags: [] },
      }),
    );
    const deletes = [];
    await page.route(/\/api\/media\/faces\/f\d$/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/').pop();
      deletes.push(id);
      // Slow enough that a second press lands while the batch is in flight.
      await new Promise((resolve) => setTimeout(resolve, 500));
      return id === 'f2'
        ? route.fulfill({ status: 500, json: { error: 'face store busy' } })
        : route.fulfill({ json: { ok: true } });
    });
    const confirms = [];
    page.on('dialog', (dialog) => {
      confirms.push(dialog.message());
      return dialog.accept();
    });

    await page.goto(`${baseUrl}/person/p1`);
    await page.getByRole('button', { name: 'Review 3 detected faces' }).click();
    const marks = page.locator('.face-reject-select input');
    await marks.nth(0).check();
    await marks.nth(1).check();
    const rejectSelected = page.getByRole('button', { name: 'Reject selected' });
    await rejectSelected.click();
    await page.waitForFunction(
      () => document.querySelector('.face-review-actions .danger')?.disabled,
    );
    // A second Enter (the page shortcut, from a face card) while the batch is
    // in flight must not send it again.
    await page.locator('.face-review-card').first().focus();
    await page.keyboard.press('Enter');
    await page.getByText('Could not remove 1 face detection', { exact: false }).waitFor();
    assert.deepEqual([...deletes].sort(), ['f1', 'f2'], 'the batch should be sent once');
    assert.equal(confirms.length, 1);
    assert.match(
      confirms[0],
      /^Remove 2 face detections\? This cannot be undone \(they won't come back on a rescan\)\.$/,
    );
    // The failed face stays marked so it can be retried.
    await page.getByText('1 face(s) selected').waitFor();
    assert.equal(await marks.nth(1).isChecked(), true);
    assert.equal(await marks.nth(0).isChecked(), false);

    // One-click reject on a single face, with its own confirmation.
    await page.getByRole('button', { name: 'Remove this face detection' }).nth(2).click();
    await page.waitForFunction(() => document.querySelectorAll('.face-review-card').length > 0);
    await page.waitForTimeout(700);
    assert.equal(deletes.filter((id) => id === 'f3').length, 1);
    assert.match(confirms.at(-1), /^Remove this face detection\? This cannot be undone/);
  } finally {
    await context.close();
  }
}
module.exports = { runFaceRejectScenarios };
