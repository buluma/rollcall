'use strict';
/* global document, window */

const assert = require('node:assert/strict');

// A 1 × 1 picture.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

// Serves `files` (full media records) as the Slideshow's list and captions.
// Files with a `vaultId` are left out while `vault.locked` is set.
// Returns the urls whose captions were asked for.
async function mockSlideshow(page, files, vault = { locked: false }) {
  const captioned = [];
  await page.route('**/api/media/slideshow', (route) =>
    route.fulfill({
      json: {
        files: files
          .filter(({ vaultId }) => !(vaultId && vault.locked))
          .map(({ url, type, author, vaultId }) => ({
            url,
            type,
            person: author?.handle || author?.name,
            vaulted: vaultId ? true : undefined,
          })),
        vaultLocked: vault.locked,
      },
    }),
  );
  await page.route('**/api/media/media-details?*', (route) => {
    const urls = new URL(route.request().url()).searchParams.getAll('url');
    captioned.push(...urls);
    return route.fulfill({ json: { files: files.filter(({ url }) => urls.includes(url)) } });
  });
  return captioned;
}

async function runOverviewScenarios(browser, signIn, baseUrl) {
  const context = await browser.newContext();
  try {
    await signIn(context);
    const page = await context.newPage();
    const files = [
      { url: '/media-files/first.jpg', type: 'image', author: { handle: '@alice' } },
      { url: '/media-files/second.jpg', type: 'image', author: { handle: '@bob' } },
      { url: '/media-files/clip.mp4', type: 'video', author: { handle: '@bob' } },
    ];
    const captioned = await mockSlideshow(page, files);
    // Real pictures with the live server's cache header.
    await page.route('**/media-files/*.jpg', (route) =>
      route.fulfill({
        body: PNG,
        contentType: 'image/png',
        headers: { 'Cache-Control': 'public, max-age=0' },
      }),
    );
    const requested = [];
    page.on('request', (request) => requested.push(new URL(request.url()).pathname));
    await page.route('**/api/media/favorites', (route) =>
      route.fulfill({ json: { favorites: [files[1].url] } }),
    );
    await page.goto(`${baseUrl}/?tab=overview`);
    await page.waitForURL(/\/overview/);
    await page.locator('#overview-image').waitFor();
    await page.locator('#overview-caption').getByText('@alice').waitFor();
    assert.equal(await page.locator('#overview-counter').textContent(), '1 / 3');
    // One list request, not a walk through media-list, and the next picture
    // and captions are fetched while the first slide is still up.
    assert.equal(requested.filter((path) => path === '/api/media/slideshow').length, 1);
    assert.equal(requested.includes('/api/media/media-list'), false);
    // Photos are the originals: thumbnails are cropped square (RC-133).
    assert.equal(
      await page.locator('#overview-image').getAttribute('src'),
      '/media-files/first.jpg',
    );
    assert.equal(requested.includes('/media-files/second.jpg'), true);
    assert.equal(
      requested.some((path) => path.startsWith('/api/media/thumb/')),
      false,
    );
    assert.deepEqual(
      captioned,
      files.map(({ url }) => url),
    );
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
    const mute = page.locator('#overview-mute-btn');
    await mute.hover();
    assert.equal(await mute.getByRole('tooltip', { includeHidden: true }).isVisible(), true);
    await mute.press('Enter');
    await mute.getByText('Mute', { exact: true }).waitFor();
    assert.equal(
      await page.getByRole('button', { name: 'Mute' }).getAttribute('aria-pressed'),
      'false',
    );
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    assert.equal(await page.locator('#overview-counter').textContent(), '2 / 3');
    // The slide uses the picture loaded ahead of it instead of asking again.
    await page.waitForFunction(() => {
      const image = document.querySelector('#overview-image');
      return image?.getAttribute('src') === '/media-files/second.jpg' && image.naturalWidth > 0;
    });
    assert.equal(requested.filter((path) => path === '/media-files/second.jpg').length, 1);
    const play = page.locator('#overview-play-btn');
    await play.press('Space');
    await play.getByText('Play', { exact: true }).waitFor();
    await play.getByText('Play slideshow', { exact: true }).waitFor();
    assert.equal(
      await page.getByRole('button', { name: 'Play slideshow' }).getAttribute('aria-pressed'),
      'false',
    );
    const fullscreen = page.locator('#overview-fullscreen-btn');
    await fullscreen.press('Enter');
    await page.getByRole('button', { name: 'Exit fullscreen' }).waitFor();
    assert.equal(await page.evaluate(() => document.fullscreenElement?.id), 'overview-player');
    // Fullscreen uses the whole screen, with the controls still on it.
    const layout = await page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
      const stage = rect('#overview-media-container');
      const image = rect('#overview-image');
      const controls = rect('.overview-controls');
      return {
        stageFillsWidth: Math.round(stage.width) === window.innerWidth,
        stageMeetsControls: stage.top === 0 && controls.top - stage.bottom <= 16,
        imageFillsStage: image.width === stage.width && image.height === stage.height,
        controlsOnScreen: controls.bottom <= window.innerHeight,
        controlsAtBottom: window.innerHeight - controls.bottom <= 16,
      };
    });
    assert.deepEqual(layout, {
      stageFillsWidth: true,
      stageMeetsControls: true,
      imageFillsStage: true,
      controlsOnScreen: true,
      controlsAtBottom: true,
    });
    await fullscreen.press('Space');
    await page.getByRole('button', { name: 'Enter fullscreen' }).waitFor();
    await page.getByLabel('Slideshow interval per image').selectOption('8000');
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem('overview-interval-ms')),
      '8000',
    );
    await page.getByLabel('Filter slideshow by media type').selectOption('video');
    await page.locator('#overview-video').waitFor();
    assert.equal(await page.locator('#overview-counter').textContent(), '1 / 1');
    // Number keys jump by tenths of the clip. The fixture has no playable video.
    await page.locator('#overview-video').evaluate((video) => {
      Object.defineProperty(video, 'duration', { value: 60 });
      Object.defineProperty(video, 'currentTime', { value: 0, writable: true });
      document.activeElement?.blur();
    });
    await page.keyboard.press('5');
    assert.equal(await page.locator('#overview-video').evaluate((video) => video.currentTime), 30);
    await page.getByLabel('Filter slideshow by media type').selectOption('');
    await page.getByLabel('Favorites only').check();
    assert.equal(await page.locator('#overview-counter').textContent(), '1 / 1');
    await page.getByLabel('Filter slideshow by person').selectOption('@alice');
    assert.equal(await page.locator('#overview-counter').textContent(), '0 / 0');
    await page.getByText('No media matches the selected slideshow filters.').waitFor();
    await page.reload();
    assert.equal(await page.getByLabel('Slideshow interval per image').inputValue(), '8000');
    assert.equal(await page.getByLabel('Favorites only').isChecked(), true);
    await page.close();
    await runVaultFilter(context, baseUrl);
  } finally {
    await context.close();
  }
}

// RC-135: play the Library, the Vault or both.
async function runVaultFilter(context, baseUrl) {
  const page = await context.newPage();
  const image = (name, handle, vaultId) => ({
    url: `/media-files/${name}.jpg`,
    type: 'image',
    author: { handle },
    vaultId,
  });
  const files = [
    image('open-1', '@alice'),
    image('secret-1', '@alice', 'v1'),
    image('open-2', '@bob'),
    image('secret-2', '@bob', 'v2'),
    { ...image('secret-3', '@bob', 'v3'), url: '/media-files/secret-3.mp4', type: 'video' },
  ];
  const vault = { locked: false };
  await mockSlideshow(page, files, vault);
  await page.route('**/api/media/favorites', (route) =>
    route.fulfill({
      json: { favorites: ['/media-files/open-1.jpg', '/media-files/secret-2.jpg'] },
    }),
  );
  await page.route('**/media-files/*.jpg', (route) =>
    route.fulfill({ body: PNG, contentType: 'image/png' }),
  );
  const counter = (text) =>
    page.waitForFunction(
      (expected) => document.querySelector('#overview-counter')?.textContent === expected,
      text,
    );
  await page.goto(`${baseUrl}/overview`);
  await counter('1 / 5');
  await page.locator('#overview-play-btn').click();
  const place = page.getByLabel('Filter slideshow by Library or Vault');
  assert.equal(await place.inputValue(), '');

  await place.selectOption('unvaulted');
  await counter('1 / 2');
  await place.selectOption('vaulted');
  await counter('1 / 3');
  // Together with every other filter, and shuffled.
  await page.getByLabel('Filter slideshow by person').selectOption('@bob');
  await counter('1 / 2');
  await page.getByLabel('Filter slideshow by media type').selectOption('image');
  await counter('1 / 1');
  assert.equal(
    await page.locator('#overview-image').getAttribute('src'),
    '/media-files/secret-2.jpg',
  );
  await page.getByLabel('Favorites only').check();
  await counter('1 / 1');
  await page.getByLabel('Filter slideshow by person').selectOption('');
  await page.getByLabel('Filter slideshow by media type').selectOption('');
  await page.getByLabel('Favorites only').uncheck();
  await page.getByRole('button', { name: 'Shuffle' }).click();
  // The current slide keeps playing, wherever the shuffle put it.
  assert.match(await page.locator('#overview-counter').textContent(), /^[123] \/ 3$/);
  await page.getByRole('button', { name: 'Shuffle' }).click();

  // Locking mid-slideshow takes the Vault's files away and says why.
  vault.locked = true;
  await page.evaluate(() => window.dispatchEvent(new Event('rollcall-vault-locked')));
  await counter('0 / 0');
  const reason = page.locator('#overview-empty-state');
  await reason.getByText('The Vault is locked').waitFor();
  assert.equal(await reason.getByRole('link').getAttribute('href'), '/vault');
  assert.equal(await page.locator('#overview-image').count(), 0);

  // The choice is remembered, and still explained after a reload.
  await page.reload();
  await reason.getByText('The Vault is locked').waitFor();
  assert.equal(await place.inputValue(), 'vaulted');
  await place.selectOption('');
  await counter('1 / 2');
  // Unlocked but nothing matches: the usual message, not the lock.
  vault.locked = false;
  files.splice(0, files.length, image('open-1', '@alice'));
  await page.reload();
  await counter('1 / 1');
  await place.selectOption('vaulted');
  await page.getByText('No media matches the selected slideshow filters.').waitFor();
  await page.close();
}

module.exports = { mockSlideshow, runOverviewScenarios };
