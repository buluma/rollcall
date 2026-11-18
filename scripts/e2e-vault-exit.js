'use strict';
const assert = require('assert');
async function runVaultExitScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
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
