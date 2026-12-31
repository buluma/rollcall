'use strict';
const assert = require('assert');
async function runVaultExitScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    await page.goto(`${baseUrl}/person/p1`);
    await page.getByText('More actions', { exact: true }).click();
    await page.getByRole('button', { name: 'Add person and media to Vault' }).click();
    await page.getByText(/Added Smoke Person and .* to the Vault/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Move person to People' }).count(), 1);

    await page.goto(`${baseUrl}/vault`);
    const people = page.getByRole('region', { name: 'People in Vault' });
    // Folded away, so the list does not push the photos down.
    const peopleToggle = page.locator('summary', { hasText: 'People in Vault' });
    await peopleToggle.waitFor();
    assert.equal(await peopleToggle.locator('.count-badge').innerText(), '1');
    assert.equal(await people.count(), 0);
    await peopleToggle.click();
    await people.getByRole('link', { name: 'Smoke Person' }).waitFor();
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
    await page.getByRole('button', { name: 'Open image second.jpg' }).waitFor();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select first.jpg' }).check();
    await page.locator('#media-bulk-bar').getByRole('button', { name: 'Move to Library' }).click();
    await page.getByRole('button', { name: 'Open image second.jpg' }).waitFor();
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor({ state: 'hidden' });

    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select first.jpg' }).check();
    await page.getByRole('button', { name: 'Add to Vault' }).click();
    await page.getByText('Added 1 file to the Vault.').waitFor();

    await page.goto(`${baseUrl}/vault`);
    await peopleToggle.click();
    await people.getByRole('button', { name: 'Move person to People' }).click();
    await people.waitFor({ state: 'hidden' });
    await page.getByText('Smoke Person returned to People.').waitFor();
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
    await page.getByRole('button', { name: 'Open image second.jpg' }).waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select first.jpg' }).check();
    await page.locator('#media-bulk-bar').getByRole('button', { name: 'Move to Library' }).click();
    await page.getByText('Returned 1 file to the Library.').waitFor();

    await page.goto(`${baseUrl}/?singles=show`);
    await page.locator('.person-card-name').filter({ hasText: 'Smoke Person' }).waitFor();
    await page.goto(`${baseUrl}/person/p1`);
    const actions = page.getByText('More actions', { exact: true });
    await actions.click();
    await page.getByRole('button', { name: 'Add person and media to Vault' }).click();
    await page.getByRole('button', { name: 'Move person to People' }).waitFor();
    await actions.click();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.locator('#person-select-all').click();
    await page.getByRole('button', { name: 'Move to Library', exact: true }).click();
    await page.getByText('Returned 2 files to the Library.').waitFor();
    await actions.click();
    await page.getByRole('button', { name: 'Move person to People' }).click();
    await page.getByText('Smoke Person returned to People.').waitFor();
    await page.goto(`${baseUrl}/library`);
    await page.getByRole('button', { name: 'Open image first.jpg' }).waitFor();
    await page.getByRole('button', { name: 'Open image second.jpg' }).waitFor();

    await page.route('**/api/vault/status', (route) =>
      route.fulfill({ json: { configured: true, unlocked: false } }),
    );
    await page.goto(`${baseUrl}/vault`);
    await page.getByRole('heading', { name: 'Vault locked' }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Back to library' }).isVisible(), true);
    await page.getByRole('link', { name: 'Back to library' }).click();
    await page.waitForURL(/\/library$/);
    await page.goto(`${baseUrl}/vault`);
    await page.getByRole('heading', { name: 'Vault locked' }).waitFor();
    await page.getByRole('link', { name: 'People', exact: true }).click();
    await page.waitForURL((url) => url.pathname === '/');
  } finally {
    await context.close();
  }
}
module.exports = { runVaultExitScenarios };
