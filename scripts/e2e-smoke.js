'use strict';
/* global document, window */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { chromium } = require('playwright');
const dns = require('dns').promises;
const { downloadToFile } = require('../lib/resilientDownloader');
const { runSidebarScenarios } = require('./e2e-sidebar');
const { runTopBarScenarios } = require('./e2e-top-bar');
const { runNarrowToolbarScenarios } = require('./e2e-narrow-toolbar');
const { runDuplicatesScenarios } = require('./e2e-duplicates');
const { runLibraryViewerScenarios } = require('./e2e-library-viewer');
const { runLibraryLayoutScenarios } = require('./e2e-library-layouts');
const { runLibrarySelectScenarios } = require('./e2e-library-select');
const { runFileAlbumScenarios } = require('./e2e-file-albums');
const { runPeopleFilterScenarios } = require('./e2e-people-filter');
const { runRecentlyAddedScenarios } = require('./e2e-recently-added');
const { runMediaChangedScenarios } = require('./e2e-media-changed');
const { runPeopleBrowseStateScenarios } = require('./e2e-people-browse-state');
const { runPersonMasonryScenarios } = require('./e2e-person-masonry');
const { runPersonMergeScenarios } = require('./e2e-person-merge');
const { runPersonGalleryPageScenarios } = require('./e2e-person-gallery-pages');
const { runPersonSizeScenarios } = require('./e2e-person-size');
const { runFaceRejectScenarios } = require('./e2e-face-reject');
const { runSplitPeopleScenarios } = require('./e2e-split-people');
const { runSeenTogetherScenarios } = require('./e2e-seen-together');
const { runPeoplePolishScenarios } = require('./e2e-people-polish');
const { runOverviewScenarios } = require('./e2e-overview');
const { runMediaMetaScenarios } = require('./e2e-media-meta');
const { runDownloadScenarios } = require('./e2e-downloads');
const { runFollowingScenarios } = require('./e2e-following');
const { runMaintenanceScenarios } = require('./e2e-maintenance');
const { runMediaViewerScenarios } = require('./e2e-media-viewer');
const { runResumeVideoScenarios } = require('./e2e-resume-video');
const { runReadyMadeScenarios } = require('./e2e-ready-made');
const { runMediaViewerActionScenarios } = require('./e2e-media-viewer-actions');
const { runMediaViewerPageScenarios } = require('./e2e-media-viewer-pages');
const { runMediaViewerDetailScenarios } = require('./e2e-media-viewer-details');
const { runAddMediaScenarios } = require('./e2e-add-media');
const { runMediaPolishScenarios } = require('./e2e-media-polish');
const { runSmartSearchScenarios } = require('./e2e-smart-search');
const { runPaletteScenarios } = require('./e2e-palette');
const { runMigrationGapScenarios } = require('./e2e-migration-gaps');
const { runVaultExitScenarios } = require('./e2e-vault-exit');
const { runVaultTrashScenarios } = require('./e2e-vault-trash');
const { runPersonFromVaultScenarios } = require('./e2e-person-from-vault');
const { runScreenLabelScenarios } = require('./e2e-screen-labels');
const { runSearchPageScenarios } = require('./e2e-search-page');
const { runAuthShellScenarios } = require('./e2e-auth-shell');
const { runHideScreenScenarios } = require('./e2e-hide-screen');
const { runReviewPolishScenarios } = require('./e2e-review-polish');
const { runMutationRaceScenarios } = require('./e2e-mutation-races');
const { runSimilarScenarios } = require('./e2e-similar');
const { runTextMatchScenarios } = require('./e2e-text-match');
const { runMomentAlbumScenarios } = require('./e2e-moment-albums');
const { runPhotoSetScenarios } = require('./e2e-photo-set');
const { runSoundScenarios } = require('./e2e-sound');
const { runFilterPillScenarios } = require('./e2e-filter-pills');
const { runUrlFilterScenarios } = require('./e2e-url-filters');
const { runSizeFilterScenarios } = require('./e2e-size-filters');
const { parseScenarioArgs, selectScenarios } = require('./e2e-scenario-select');

const ROOT_DIR = path.join(__dirname, '..');
const AUTH_TOKEN = 'rollcall-e2e-smoke-token';

async function runBrowserScraperSmoke() {
  const previousBaseUrl = process.env.TIKTOK_WEB_BASE_URL;
  const profile = {
    __DEFAULT_SCOPE__: {
      'webapp.user-detail': {
        userInfo: {
          user: { id: 'bun-user-id', secUid: 'bun-sec-uid', uniqueId: 'bunbrowserfixture' },
          stats: { followerCount: 7, followingCount: 2, heartCount: 11, videoCount: 1 },
        },
      },
    },
  };
  const server = http.createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(
      `<script>setTimeout(() => { const node = document.createElement('script'); node.id = '__UNIVERSAL_DATA_FOR_REHYDRATION__'; node.textContent = ${JSON.stringify(JSON.stringify(profile))}; document.body.appendChild(node); }, 50);</script>`,
    );
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  process.env.TIKTOK_WEB_BASE_URL = `http://127.0.0.1:${server.address().port}`;

  try {
    const scraper = require('../lib/tiktokProfileScraper');
    const result = await scraper.resolveUsername('bunbrowserfixture');
    assert.strictEqual(result.ok, true, 'browser should extract the hydrated profile');
    assert.strictEqual(result.secUid, 'bun-sec-uid');
    assert.strictEqual(result.uniqueId, 'bunbrowserfixture');
    await scraper.closeBrowser();
  } finally {
    if (previousBaseUrl === undefined) delete process.env.TIKTOK_WEB_BASE_URL;
    else process.env.TIKTOK_WEB_BASE_URL = previousBaseUrl;
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runDownloaderTransportSmoke() {
  const nativeFetch = globalThis.fetch;
  const nativeLookup = dns.lookup;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-downloader-smoke-'));
  const outputPath = path.join(directory, 'fixture.mp4');
  const calls = [];
  dns.lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://cdn2.example.com/fixture.mp4' },
      });
    }
    return new Response(Readable.toWeb(Readable.from([Buffer.alloc(4096, 0x5a)])), {
      status: 200,
      headers: { 'content-type': 'video/mp4' },
    });
  };

  try {
    const result = await downloadToFile(
      [{ url: 'https://cdn.example.com/fixture.mp4' }],
      outputPath,
    );
    assert.strictEqual(result.size, 4096);
    assert.strictEqual(result.finalUrl, 'https://cdn2.example.com/fixture.mp4');
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0].options.redirect, 'manual');
    await assert.rejects(
      downloadToFile([{ url: 'http://127.0.0.1/blocked' }], outputPath),
      /blocked_private_address/,
    );
    assert.strictEqual(calls.length, 2, 'private URLs must be rejected before fetch');
  } finally {
    globalThis.fetch = nativeFetch;
    dns.lookup = nativeLookup;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-e2e-'));
  const mediaDir = path.join(root, 'media');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(mediaDir);
  fs.mkdirSync(dataDir);

  // The smoke test exercises the rendered cards, not image decoding. Reuse a
  // valid SVG for both media files so the browser has real static requests.
  const favicon = fs.readFileSync(path.join(ROOT_DIR, 'web/static/favicon.svg'));
  fs.writeFileSync(path.join(mediaDir, 'first.jpg'), favicon);
  fs.writeFileSync(path.join(mediaDir, 'second.jpg'), favicon);
  fs.writeFileSync(
    path.join(dataDir, 'rollcall-index.json'),
    JSON.stringify({
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexed: [],
      indexedUrls: [],
      faces: [],
      persons: [
        { id: 'unknown-fixture', name: 'Person 2', nameSource: 'default', mediaUrls: [] },
        {
          id: 'p1',
          name: 'Smoke Person',
          faceCount: 2,
          confidence: 0.9,
          mediaUrls: ['/media-files/first.jpg', '/media-files/second.jpg'],
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(dataDir, 'media-meta.json'),
    JSON.stringify({
      'first.jpg': { createdAt: 1735689600 },
      'second.jpg': {
        createdAt: 1733011200,
        provenance: {
          method: 'download',
          arrivedAt: Math.floor(Date.now() / 1000),
          arrivalBasis: 'imported',
          importJobId: 'smoke-batch',
          sourceUrl: null,
          sourceAccount: null,
          originalName: null,
        },
      },
    }),
  );

  return { root, mediaDir, dataDir };
}

// Browsers authenticate with the password session; with password auth configured
// the server ignores a token stored in the browser.
async function signIn(context, baseUrl) {
  const response = await context.request.post(`${baseUrl}/api/auth/login`, {
    data: { password: 'fixture-password' },
  });
  assert.strictEqual(response.ok(), true, 'fixture password should sign in');
}

function startServer(fixture, port) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      INDEXER_AUTH_TOKEN: AUTH_TOKEN,
      ROLLCALL_AUTH_PASSWORD_HASH:
        'scrypt$131072$8$1$AQEBAQEBAQEBAQEBAQEBAQ$6bHynk0Kfuo1B8ocxCLEgrE144x6-SiXACNcjijD3dk',
      ROLLCALL_SESSION_SECRET: 'sidebar-smoke-session-secret',
      ROLLCALL_DATA_DIR: fixture.dataDir,
      ROLLCALL_MEDIA_DIR: fixture.mediaDir,
      ROLLCALL_SIDECAR_URL: 'http://127.0.0.1:9',
      // No sidecar here, so skip the background CLIP embedding and OCR;
      // smart search itself stays wired and reports the sidecar as unavailable.
      ROLLCALL_CLIP_SEARCH: 'false',
      ROLLCALL_OCR_SEARCH: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk.toString()));
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));
  return { child, output };
}

async function waitForServer(readyUrl, child, output) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode}):\n${output.join('')}`);
    }
    try {
      const response = await fetch(readyUrl);
      if (response.ok) return;
    } catch {
      // The listener may not be ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become ready:\n${output.join('')}`);
}

// Scenarios that predate the per-area e2e-*.js modules and live here.
async function runCoreScenarios({ browser, baseUrl }) {
  const context = await browser.newContext();
  await signIn(context, baseUrl);
  const page = await context.newPage();

  await page.goto(`${baseUrl}/missing-page`);
  const errorPage = page.locator('.error-page');
  const retry = errorPage.getByRole('button', { name: 'Try again' });
  const people = errorPage.getByRole('link', { name: 'Back to people' });
  const library = errorPage.getByRole('link', { name: 'Browse library' });
  const errorHeading = errorPage.getByRole('heading', { level: 1 });
  await errorPage.getByText('ERROR 404', { exact: true }).waitFor();
  assert.equal(await errorHeading.innerText(), 'Page not found');
  assert.equal(await page.title(), 'Page not found · Rollcall');
  assert.equal(await retry.count(), 0);
  await library.click();
  await page.waitForURL(`${baseUrl}/library`);
  await page.goto(`${baseUrl}/missing-page`);
  await people.click();
  await page.waitForURL(`${baseUrl}/`);

  // Fail the profile data request, then let the retry reach the real page.
  const profile = page.locator('.person-card-image-link').first();
  await profile.waitFor();
  const target = `${baseUrl}/person/smoke-person?from=bookmark&view=grid`;
  const profileData = '**/person/smoke-person/__data.json**';
  // Not with { times: 1 }: Playwright then stops intercepting while the page is
  // still loading, and now and then a request of it never got an answer (RC-207).
  await page.route(profileData, (route) =>
    route.fulfill({ status: 503, json: { message: 'Service unavailable' } }),
  );
  // Follow the link without hover or focus preloading the failure.
  await profile.evaluate((link, href) => {
    link.setAttribute('href', href);
    link.click();
  }, target);
  await errorPage.getByText('ERROR 503').waitFor();
  assert.equal(await errorHeading.innerText(), 'Something went out of focus.');
  assert.equal(await people.getAttribute('href'), '/');
  assert.equal(await library.getAttribute('href'), '/library');
  assert.equal(await retry.count(), 1);
  await page.unroute(profileData);
  await retry.click();
  await page.getByRole('heading', { name: 'Smoke Person' }).waitFor();
  assert.equal(page.url(), target);

  await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
  await page.locator('.persons-grid .person-card').first().waitFor();
  assert.strictEqual(await page.locator('.person-card-name').first().textContent(), 'Smoke Person');

  const sidebarLabels = await page.locator('.sidebar-nav .sidebar-label').allTextContents();
  async function assertSidebar() {
    await page.locator('#review-count').waitFor();
    await page.locator('.system-status:not([data-state="loading"])').waitFor({ state: 'attached' });
    await page.locator('.sidebar-auth-action').getByText('Sign out').waitFor();
  }
  await assertSidebar();
  // Opening by ID replaces the URL with the slug; the slug route must reuse
  // the page already loaded instead of fetching the profile again.
  const profileRequests = [];
  const countProfileRequest = (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (/^\/api\/media\/persons\/[^/]+$/.test(pathname) && searchParams.get('offset') === '0')
      profileRequests.push(pathname);
  };
  page.on('request', countProfileRequest);
  await page.goto(`${baseUrl}/person.html?id=p1&from=bookmark#sticky-sentinel`, {
    waitUntil: 'networkidle',
  });
  await page.waitForURL((url) => url.pathname === '/person/smoke-person');
  await page.getByRole('heading', { name: 'Smoke Person' }).waitFor();
  page.off('request', countProfileRequest);
  assert.deepStrictEqual(profileRequests, ['/api/media/persons/p1']);
  assert.equal(new URL(page.url()).search, '?from=bookmark');
  assert.equal(new URL(page.url()).hash, '#sticky-sentinel');
  await assertSidebar();
  assert.deepStrictEqual(
    await page.locator('.sidebar-nav .sidebar-label').allTextContents(),
    sidebarLabels,
  );
  await page.locator('.sidebar-item[href="/review"]').click();
  await page.waitForURL(/\/review/);
  await page.locator('.sidebar-item[href="/review"][aria-current="page"]').waitFor();
  await page.goto(`${baseUrl}/person/p1`, { waitUntil: 'networkidle' });
  const viewSelect = page.getByLabel('Profile media layout');
  await viewSelect.waitFor();
  assert.strictEqual(await viewSelect.inputValue(), 'grid', 'Grid should be the default layout');
  await page.locator('#person-media-grid .media-card').first().waitFor();
  assert.strictEqual(await page.locator('#person-media-grid .media-card').count(), 2);
  assert.strictEqual(await page.locator('.media-date-header').count(), 0);

  await viewSelect.selectOption('timeline');
  await page.locator('.media-date-header').first().waitFor();
  assert.strictEqual(await page.locator('.media-date-header').count(), 2);
  await page.reload({ waitUntil: 'networkidle' });
  assert.strictEqual(await viewSelect.inputValue(), 'timeline', 'Timeline choice should persist');

  for (const route of [
    '/',
    '/albums',
    '/library',
    '/vault',
    '/search',
    '/favorites',
    '/maintenance',
    '/person/p1',
  ]) {
    await page.goto(`${baseUrl}${route}`);
    const main = page.locator('#main-content main');
    const padding = () => main.evaluate((element) => window.getComputedStyle(element).padding);
    assert.strictEqual(await padding(), '16px 24px 40px', `${route} desktop padding`);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.strictEqual(await padding(), '16px 24px 40px', `${route} mobile padding`);
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  await context.close();
  const freshContext = await browser.newContext();
  await signIn(freshContext, baseUrl);
  const freshPage = await freshContext.newPage();
  await freshPage.goto(`${baseUrl}/person/p1`, { waitUntil: 'networkidle' });
  await freshPage.getByLabel('Profile media layout').waitFor();
  assert.strictEqual(
    await freshPage.getByLabel('Profile media layout').inputValue(),
    'grid',
    'A fresh browser session should start in Grid',
  );
  await freshPage.goto(`${baseUrl}/person/smoke-person`);
  await freshPage.getByRole('heading', { name: 'Smoke Person' }).waitFor();
  // Restore the name only once a rename was saved, so a failure before that
  // reports the original error instead of a cleanup step's timeout.
  let renamed = false;
  try {
    await freshPage.getByRole('button', { name: 'Rename this person' }).click();
    await freshPage
      .getByRole('textbox', { name: 'Rename this person' })
      .fill('Renamed Smoke Person');
    await freshPage.getByRole('button', { name: 'Save', exact: true }).click();
    renamed = true;
    await freshPage.getByRole('heading', { name: 'Renamed Smoke Person' }).waitFor();
    assert.equal(new URL(freshPage.url()).pathname, '/person/smoke-person');
    await freshPage.reload();
    await freshPage.getByRole('heading', { name: 'Renamed Smoke Person' }).waitFor();
  } finally {
    if (renamed) {
      await freshPage.getByRole('button', { name: 'Rename this person' }).click();
      await freshPage.getByRole('textbox', { name: 'Rename this person' }).fill('Smoke Person');
      await freshPage.getByRole('button', { name: 'Save', exact: true }).click();
      await freshPage.getByRole('heading', { name: 'Smoke Person', exact: true }).waitFor();
    }
  }
  await freshContext.close();
}

async function runInboxScenarios({ browser, baseUrl }) {
  const inboxContext = await browser.newContext();
  await signIn(inboxContext, baseUrl);
  const inboxPage = await inboxContext.newPage();
  await inboxPage.goto(`${baseUrl}/?tab=inbox`, { waitUntil: 'networkidle' });
  await inboxPage.locator('[aria-label="New media"] .media-card').first().waitFor();
  assert.strictEqual(await inboxPage.locator('[aria-label="New media"] .media-card').count(), 1);
  await inboxPage.locator('[aria-label="New media"] .media-card .media-thumb').first().click();
  await inboxPage.locator('.lightbox-info').click();
  await inboxPage.locator('.lightbox-meta-provenance').waitFor({ state: 'visible' });
  await inboxPage.keyboard.press('Escape');
  assert.strictEqual(
    await inboxPage.locator('[aria-label="New media"] .media-card').count(),
    1,
    'opening media must not review it',
  );
  const bulkReview = (label) => inboxPage.getByRole('button', { name: label, exact: true });
  assert.equal(await bulkReview('Mark 1 Library item reviewed').count(), 1);
  await bulkReview('Mark 1 Library item reviewed').press('Enter');
  await inboxPage
    .getByRole('status')
    .filter({ hasText: 'Marked 1 Library item reviewed.' })
    .waitFor();
  assert.equal(
    await inboxPage.evaluate(() => document.activeElement.textContent),
    'New media inbox',
  );
  await inboxPage.locator('[aria-label="New media"] .media-card').waitFor({ state: 'detached' });
  await inboxPage.getByLabel('Inbox review status').selectOption('reviewed');
  await inboxPage.locator('[aria-label="New media"] .media-card').first().waitFor();
  assert.strictEqual(await inboxPage.locator('[aria-label="New media"] .media-card').count(), 1);
  await inboxPage.reload({ waitUntil: 'networkidle' });
  assert.strictEqual(await inboxPage.getByLabel('Inbox review status').inputValue(), 'reviewed');
  const files = Array.from({ length: 15 }, (_, i) => ({
    url: `/media-files/inbox-${i}.jpg`,
    type: 'image',
    inboxReviewedAt: i < 12 ? null : 1,
  }));
  await inboxPage.route('**/api/media/media-list?**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('inbox') !== 'all') return route.continue();
    const shown = params.get('vault') === 'vaulted' ? files.slice(-1) : files;
    await route.fulfill({ json: { files: shown, total: shown.length } });
  });
  await inboxPage.route('**/api/media/inbox/review', async (route) => {
    const eligible = files.filter((file) => !file.inboxReviewedAt);
    assert.deepEqual(route.request().postDataJSON(), {
      urls: eligible.map((f) => f.url),
      reviewed: true,
    });
    for (const file of eligible) file.inboxReviewedAt = 1;
    await route.fulfill({ json: { updated: eligible.length, reviewed: true } });
  });
  await inboxPage.getByLabel('Inbox review status').selectOption('all');
  await bulkReview('Mark 12 Library items reviewed').waitFor();
  await inboxPage.getByLabel('Inbox media scope').selectOption('vaulted');
  await inboxPage.getByRole('button', { name: 'Open inbox-14.jpg' }).waitFor();
  assert.equal(await inboxPage.locator('[aria-label="New media"] .media-card').count(), 1);
  assert.equal(await bulkReview('Mark 0 Vault items reviewed').isDisabled(), true);
  await inboxPage.getByLabel('Inbox media scope').selectOption('unvaulted');
  await bulkReview('Mark 12 Library items reviewed').click();
  await inboxPage
    .getByRole('status')
    .filter({ hasText: 'Marked 12 Library items reviewed.' })
    .waitFor();
  assert.equal(await bulkReview('Mark 0 Library items reviewed').isDisabled(), true);
  await inboxContext.close();
}

async function runReviewScenarios({ browser, baseUrl }) {
  const reviewContext = await browser.newContext();
  await signIn(reviewContext, baseUrl);
  const reviewPage = await reviewContext.newPage();
  // The legacy unknown tab link still opens that queue; plain Review opens New media.
  await reviewPage.goto(`${baseUrl}/?tab=unknown`, { waitUntil: 'networkidle' });
  await reviewPage.getByRole('button', { name: 'Mark reviewed', exact: true }).waitFor();
  // Earlier scenarios change how many items await review, so assert the change
  // this scenario makes rather than an absolute count.
  await reviewPage.waitForFunction(() =>
    /^\d+$/.test(document.getElementById('review-count').textContent),
  );
  const startCount = Number(await reviewPage.locator('#review-count').textContent());
  await reviewPage.getByRole('button', { name: 'Mark reviewed', exact: true }).click();
  await reviewPage
    .locator('[aria-label="Unknown people"] .person-card')
    .waitFor({ state: 'detached' });
  await reviewPage.waitForFunction(
    (expected) => document.getElementById('review-count').textContent === expected,
    String(startCount - 1),
  );
  await reviewPage.reload({ waitUntil: 'networkidle' });
  assert.strictEqual(
    await reviewPage.locator('[aria-label="Unknown people"] .person-card').count(),
    0,
  );
  await reviewPage.getByLabel('Unknown person review status').selectOption('reviewed');
  await reviewPage.getByRole('button', { name: 'Mark unreviewed' }).waitFor();
  await reviewPage.getByRole('button', { name: 'Mark unreviewed' }).click();
  await reviewPage.waitForFunction(
    (expected) => document.getElementById('review-count').textContent === expected,
    String(startCount),
  );
  await reviewContext.close();
}

// Area modules share one call shape; webUrl is used by the few that load the
// web service directly and ignored by the rest.
const area = (name, runScenarios) => ({
  name,
  browser: true,
  run: (ctx) => runScenarios(ctx.browser, ctx.signIn, ctx.baseUrl, ctx.webUrl),
});

// One entry per focused run name (`bun run e2e:smoke -- sidebar palette`).
// With no names every scenario runs in this order against one shared fixture;
// a scenario that runs alone gets a fresh fixture, so it must not depend on
// state left behind by an earlier one.
const SCENARIOS = [
  { name: 'downloader', run: runDownloaderTransportSmoke },
  { name: 'scraper', run: runBrowserScraperSmoke },
  { name: 'core', browser: true, run: runCoreScenarios },
  { name: 'inbox', browser: true, run: runInboxScenarios },
  area('sidebar', runSidebarScenarios),
  area('top-bar', runTopBarScenarios),
  area('narrow-toolbar', runNarrowToolbarScenarios),
  area('duplicates', runDuplicatesScenarios),
  area('library-viewer', runLibraryViewerScenarios),
  area('library-select', runLibrarySelectScenarios),
  area('library-layouts', runLibraryLayoutScenarios),
  area('people-filter', runPeopleFilterScenarios),
  area('recently-added', runRecentlyAddedScenarios),
  area('media-changed', runMediaChangedScenarios),
  area('face-reject', runFaceRejectScenarios),
  area('split-people', runSplitPeopleScenarios),
  area('seen-together', runSeenTogetherScenarios),
  area('people-browse-state', runPeopleBrowseStateScenarios),
  area('person-merge', runPersonMergeScenarios),
  area('person-gallery-pages', runPersonGalleryPageScenarios),
  area('person-size', runPersonSizeScenarios),
  area('person-masonry', runPersonMasonryScenarios),
  area('people-polish', runPeoplePolishScenarios),
  area('overview', runOverviewScenarios),
  area('media-meta', runMediaMetaScenarios),
  area('following', runFollowingScenarios),
  area('downloads', runDownloadScenarios),
  area('maintenance', runMaintenanceScenarios),
  area('media-viewer', runMediaViewerScenarios),
  area('resume-video', runResumeVideoScenarios),
  area('media-viewer-actions', runMediaViewerActionScenarios),
  area('media-viewer-details', runMediaViewerDetailScenarios),
  area('media-viewer-pages', runMediaViewerPageScenarios),
  area('add-media', runAddMediaScenarios),
  area('media-polish', runMediaPolishScenarios),
  area('smart-search', runSmartSearchScenarios),
  area('similar', runSimilarScenarios),
  area('text-match', runTextMatchScenarios),
  area('moment-albums', runMomentAlbumScenarios),
  area('file-albums', runFileAlbumScenarios),
  area('ready-made', runReadyMadeScenarios),
  area('photo-set', runPhotoSetScenarios),
  area('sound', runSoundScenarios),
  area('filter-pills', runFilterPillScenarios),
  area('url-filters', runUrlFilterScenarios),
  area('size-filters', runSizeFilterScenarios),
  area('palette', runPaletteScenarios),
  area('migration-gaps', runMigrationGapScenarios),
  area('vault-exit', runVaultExitScenarios),
  area('vault-trash', runVaultTrashScenarios),
  area('person-from-vault', runPersonFromVaultScenarios),
  area('search-page', runSearchPageScenarios),
  area('screen-labels', runScreenLabelScenarios),
  {
    name: 'auth-shell',
    browser: true,
    run: (ctx) => runAuthShellScenarios(ctx.browser, ctx.baseUrl),
  },
  area('hide-screen', runHideScreenScenarios),
  area('review-polish', runReviewPolishScenarios),
  area('mutation-races', runMutationRaceScenarios),
  { name: 'review', browser: true, run: runReviewScenarios },
];

async function run({ names, selected }) {
  for (const scenario of selected.filter((s) => !s.browser)) await scenario.run();
  const browserScenarios = selected.filter((s) => s.browser);
  if (browserScenarios.length > 0) await runBrowserScenarios(browserScenarios);

  console.log(
    names.length === 0
      ? 'E2E smoke passed: auth, Inbox, quality review, media layouts, mobile/collapsed sidebars, outages/recovery, and back/forward navigation.'
      : `E2E smoke passed: ${selected.map((s) => s.name).join(', ')}.`,
  );
}

async function runBrowserScenarios(scenarios) {
  const fixture = makeFixture();
  const port = 18000 + Math.floor(Math.random() * 1000);
  const indexerUrl = `http://127.0.0.1:${port}`;
  const webPort = port + 1000;
  const web = spawn('node', ['build'], {
    cwd: path.join(ROOT_DIR, 'web'),
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(webPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const webOutput = [];
  web.stdout.on('data', (chunk) => webOutput.push(chunk.toString()));
  web.stderr.on('data', (chunk) => webOutput.push(chunk.toString()));
  const proxy = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // Mirrors the production proxy: backend paths go to the indexer, every
    // page and SvelteKit asset to the web service.
    const isBackend =
      url.pathname === '/health' ||
      ['/api/', '/tiktok/', '/media-files/'].some((prefix) => url.pathname.startsWith(prefix));
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: isBackend ? port : webPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      },
    );
    upstream.on('error', (error) => {
      res.writeHead(502);
      res.end(error.message);
    });
    req.pipe(upstream);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${proxy.address().port}`;
  const { child, output } = startServer(fixture, port);
  let browser;

  try {
    // The indexer is API-only, so readiness is an always-open API route.
    await waitForServer(`${indexerUrl}/api/auth/status`, child, output);
    await waitForServer(`http://127.0.0.1:${webPort}/`, web, webOutput);

    const unauthorized = await fetch(`${baseUrl}/api/media/persons`);
    assert.strictEqual(unauthorized.status, 401, 'API should require the auth token');

    browser = await chromium.launch({ headless: true });
    const ctx = {
      browser,
      baseUrl,
      webUrl: `http://127.0.0.1:${webPort}`,
      signIn: (context) => signIn(context, baseUrl),
    };
    for (const scenario of scenarios) await scenario.run(ctx);
  } finally {
    await browser?.close();
    child.kill('SIGTERM');
    web.kill('SIGTERM');
    await new Promise((resolve) => proxy.close(resolve));
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
}

function main(argv) {
  let names;
  let selected;
  try {
    const args = parseScenarioArgs(argv);
    if (args.list) {
      console.log(SCENARIOS.map((scenario) => scenario.name).join('\n'));
      return;
    }
    names = args.names;
    selected = selectScenarios(SCENARIOS, names);
  } catch (error) {
    // A usage mistake, not a test failure: no stack, and nothing was started.
    console.error(`${error.message}\nUsage: bun run e2e:smoke [--list] [scenario ...]`);
    process.exitCode = 2;
    return;
  }
  run({ names, selected }).catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}

main(process.argv.slice(2));
