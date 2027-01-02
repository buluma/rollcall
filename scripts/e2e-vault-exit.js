'use strict';
/* global window */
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

    let unlocked = false;
    let statusUnavailable = false;
    const initialCheck = Promise.withResolvers();
    await page.route('**/api/vault/status', async (route) => {
      await initialCheck.promise;
      return statusUnavailable
        ? route.fulfill({ status: 503, json: { error: 'Vault status unavailable' } })
        : route.fulfill({ json: { configured: true, unlocked } });
    });
    await page.route('**/api/vault/unlock', (route) => {
      unlocked = route.request().postDataJSON().password === 'fixture-vault-password';
      return unlocked
        ? route.fulfill({ json: { ok: true } })
        : route.fulfill({ status: 401, json: { error: 'Incorrect Vault password' } });
    });
    await page.route('**/api/vault/lock', (route) => {
      unlocked = false;
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/media/media-list?*', (route) => {
      if (!unlocked || new URL(route.request().url()).searchParams.get('vault') !== 'vaulted')
        return route.continue();
      return route.fulfill({
        json: {
          files: [{ url: '/media-files/first.jpg', type: 'image', vaultId: 'fixture-vault-item' }],
          total: 1,
          typeCounts: { image: 1 },
        },
      });
    });

    const vaultUrl = `${baseUrl}/vault?sort=name`;
    const toolbar = page.locator('.library-primary-toolbar');
    const locked = page.getByRole('heading', { name: 'Vault locked' });
    const password = page.getByLabel('Vault password');
    const trash = page.getByRole('link', { name: /^Trash(?: |$)/ });
    const select = page.getByRole('button', { name: 'Select', exact: true });
    const first = page.getByRole('button', { name: 'Open image first.jpg' });
    const lock = page.getByRole('button', { name: 'Lock Vault' });

    const statusRequest = page.waitForRequest('**/api/vault/status');
    try {
      await page.goto(vaultUrl);
      await statusRequest;
      assert.equal(await toolbar.count(), 0, 'gallery controls wait for the Vault check');
    } finally {
      initialCheck.resolve();
    }

    await locked.waitFor();
    assert.equal(await toolbar.count(), 0);
    assert.equal(await trash.count(), 0);
    await page.getByRole('button', { name: 'Hide page' }).focus();
    await page.keyboard.press('Tab');
    assert.equal(
      await password.evaluate((field) => field === field.ownerDocument.activeElement),
      true,
    );

    await password.fill('incorrect');
    await password.press('Enter');
    const unlockError = page.locator('#vault-unlock-form').getByRole('alert');
    await unlockError.waitFor();
    assert.equal(await unlockError.innerText(), 'Incorrect Vault password');
    assert.equal(await password.getAttribute('aria-invalid'), 'true');
    assert.equal(await toolbar.count(), 0);

    // Unlocked in another tab instead: the error is over, also at the next lock.
    unlocked = true;
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    await first.waitFor();
    await lock.click();
    await locked.waitFor();
    assert.equal(await unlockError.count(), 0);

    const unlock = async () => {
      await password.fill('fixture-vault-password');
      await password.press('Enter');
      await first.waitFor();
      await trash.waitFor();
      assert.equal(await page.locator('#media-sort').inputValue(), 'name');
    };
    await unlock();
    await select.click();
    await page.getByRole('checkbox', { name: 'Select first.jpg' }).check();
    await page.getByText('1 selected', { exact: true }).waitFor();
    await lock.click();
    await locked.waitFor();
    assert.equal(await toolbar.count(), 0);
    assert.equal(await first.count(), 0);
    assert.equal(await trash.count(), 0);
    assert.equal(await page.locator('#media-bulk-bar').count(), 0);

    await unlock();
    await select.waitFor();
    assert.equal(await page.locator('#media-bulk-bar').count(), 0);
    await lock.click();
    await locked.waitFor();
    await page.getByRole('link', { name: 'Back to library' }).click();
    await page.waitForURL(/\/library$/);

    statusUnavailable = true;
    await page.goto(`${baseUrl}/vault`);
    const statusError = page.locator('main').getByRole('alert');
    await statusError.waitFor();
    assert.equal(await statusError.innerText(), 'Could not load media: Vault status unavailable');
    assert.equal(await toolbar.count(), 0);
    statusUnavailable = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await locked.waitFor();
    await page.getByRole('link', { name: 'People', exact: true }).click();
    await page.waitForURL((url) => url.pathname === '/');
  } finally {
    await context.close();
  }
}
module.exports = { runVaultExitScenarios };
