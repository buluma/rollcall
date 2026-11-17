'use strict';
/* global document, window */

const assert = require('node:assert/strict');

async function runOverviewScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const files = [
      { url: '/media-files/first.jpg', type: 'image', author: { handle: '@alice' } },
      { url: '/media-files/second.jpg', type: 'image', author: { handle: '@bob' } },
      { url: '/media-files/clip.mp4', type: 'video', author: { handle: '@bob' } },
      {
        url: '/media-files/locked.jpg',
        type: 'image',
        vaultLocked: true,
        author: { handle: '@locked' },
      },
    ];
    await page.route('**/api/media/media-list?*', (route) =>
      route.fulfill({ json: { files, total: files.length } }),
    );
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: [files[1].url] } }),
    );
    await page.goto(`${baseUrl}/?tab=overview`);
    await page.waitForURL(/\/overview/);
    await page.locator('#overview-image').waitFor();
    await page.locator('#overview-caption').getByText('@alice').waitFor();
    assert.equal(await page.locator('#overview-counter').textContent(), '1 / 3');
    files.push({ url: '/media-files/new.jpg', type: 'image', author: { handle: '@new' } });
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    await page.waitForFunction(() =>
      document.querySelector('#overview-counter')?.textContent.endsWith('/ 4'),
    );
    files.pop();
    await page.evaluate(() => window.dispatchEvent(new Event('rollcall-media-changed')));
    await page.waitForFunction(() =>
      document.querySelector('#overview-counter')?.textContent.endsWith('/ 3'),
    );
    await page.getByRole('button', { name: 'Shuffle' }).click();
    assert.equal(
      await page.getByRole('button', { name: 'Shuffle' }).getAttribute('aria-pressed'),
      'true',
    );
    await page.getByRole('button', { name: 'Shuffle' }).click();
    await page.getByRole('button', { name: 'Unmute' }).click();
    assert.equal(
      await page.getByRole('button', { name: 'Mute' }).getAttribute('aria-pressed'),
      'false',
    );
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    assert.equal(await page.locator('#overview-counter').textContent(), '2 / 3');
    assert.equal(await page.locator('#overview-person-filter option[value="@locked"]').count(), 0);
    await page.getByRole('button', { name: 'Pause slideshow' }).click();
    assert.equal(
      await page.getByRole('button', { name: 'Play slideshow' }).getAttribute('aria-pressed'),
      'false',
    );
    await page.getByLabel('Slideshow interval per image').selectOption('8000');
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem('overview-interval-ms')),
      '8000',
    );
    await page.getByLabel('Filter slideshow by media type').selectOption('video');
    await page.locator('#overview-video').waitFor();
    assert.equal(await page.locator('#overview-counter').textContent(), '1 / 1');
    await page.getByLabel('Filter slideshow by media type').selectOption('');
    await page.getByLabel('Favorites only').check();
    assert.equal(await page.locator('#overview-counter').textContent(), '1 / 1');
    await page.getByLabel('Filter slideshow by person').selectOption('@alice');
    assert.equal(await page.locator('#overview-counter').textContent(), '0 / 0');
    await page.getByText('No media matches the selected slideshow filters.').waitFor();
    await page.reload();
    assert.equal(await page.getByLabel('Slideshow interval per image').inputValue(), '8000');
    assert.equal(await page.getByLabel('Favorites only').isChecked(), true);
  } finally {
    await context.close();
  }
}

module.exports = { runOverviewScenarios };
