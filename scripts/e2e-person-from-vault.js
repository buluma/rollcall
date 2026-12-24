'use strict';
const assert = require('assert');

// Making a person by hand from a Vault file without faces, in the viewer's
// info panel: create, add a second file to them, find them under People, undo.
async function runPersonFromVaultScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const openDetails = async (area, name) => {
      await page.goto(`${baseUrl}/${area}`);
      await page.getByRole('button', { name: `Open image ${name}` }).click();
      await page.keyboard.press('i');
      return page.getByRole('dialog', { name: 'Media viewer' });
    };

    let viewer = await openDetails('library', 'first.jpg');
    await viewer.getByText('Import details').waitFor();
    assert.equal(await viewer.getByRole('form', { name: 'Add a person' }).count(), 0);

    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select first.jpg' }).check();
    await page.getByRole('checkbox', { name: 'Select second.jpg' }).check();
    await page.getByRole('button', { name: 'Add to Vault' }).click();
    // The fixture's two files are byte-identical, so the second is a duplicate.
    await page.getByText(/Added 1 file to the Vault/).waitFor();

    viewer = await openDetails('vault', 'first.jpg');
    const form = viewer.getByRole('form', { name: 'Add a person' });
    const field = form.getByRole('combobox', { name: "Person's name" });
    await form.getByRole('button', { name: 'Create person' }).click();
    await form.getByText('Type a name first.').waitFor();

    // Escape closes the open list, not the viewer around it.
    await field.fill('Vault Newcomer');
    await page.getByRole('listbox', { name: "Person's name" }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('listbox', { name: "Person's name" }).waitFor({ state: 'hidden' });
    assert.equal(await viewer.isVisible(), true);
    assert.equal(await field.inputValue(), 'Vault Newcomer');

    await field.press('Enter');
    await field.press('Enter');
    await form.getByText('Created Vault Newcomer.').waitFor();
    const chip = viewer.getByRole('link', { name: 'Vault Newcomer' });
    await chip.waitFor();

    // Typing the name again offers the person that now exists, not a second one.
    await field.fill('vault newcomer');
    await form.getByRole('button', { name: 'Add to Vault Newcomer' }).waitFor();

    // Listed even though People hides one-off detections by default.
    await page.goto(baseUrl);
    await page.locator('.person-card-name').filter({ hasText: 'Vault Newcomer' }).waitFor();

    viewer = await openDetails('vault', 'first.jpg');
    await viewer.getByRole('link', { name: 'Vault Newcomer' }).click();
    await page.waitForURL(/\/person\/vault-newcomer$/);
    await page.getByText(/0 detected faces .* 1 media file/).waitFor();
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();

    viewer = await openDetails('vault', 'first.jpg');
    await viewer.getByRole('button', { name: 'Remove Vault Newcomer from this file' }).click();
    await viewer.getByText('Removed Vault Newcomer, who had no other files.').waitFor();
    await viewer.getByRole('link', { name: 'Vault Newcomer' }).waitFor({ state: 'detached' });

    await page.goto(`${baseUrl}/vault`);
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select first.jpg' }).check();
    await page.locator('#media-bulk-bar').getByRole('button', { name: 'Move to Library' }).click();
    await page.getByText('Returned 1 file to the Library.').waitFor();
  } finally {
    await context.close();
  }
}
module.exports = { runPersonFromVaultScenarios };
