'use strict';
/* global document */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { chromium } = require('playwright');
const dns = require('dns').promises;
const { downloadToFile } = require('../lib/resilientDownloader');
const { runSidebarScenarios } = require('./e2e-sidebar');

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
  const nativeLookup = dns.lookup;
  const nativeHttpsRequest = https.request;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-downloader-smoke-'));
  const outputPath = path.join(directory, 'fixture.mp4');
  const calls = [];
  dns.lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  https.request = (url, options, callback) => {
    calls.push({ url: url.toString(), options });
    const request = new EventEmitter();
    request.end = () => {
      process.nextTick(() => {
        const response = new PassThrough();
        response.statusCode = calls.length === 1 ? 302 : 200;
        response.headers =
          calls.length === 1
            ? { location: 'https://cdn2.example.com/fixture.mp4' }
            : { 'content-type': 'video/mp4' };
        callback(response);
        response.end(calls.length === 1 ? Buffer.alloc(0) : Buffer.alloc(4096, 0x5a));
      });
    };
    request.destroy = (error) => {
      if (error) process.nextTick(() => request.emit('error', error));
    };
    return request;
  };

  try {
    const result = await downloadToFile(
      [{ url: 'https://cdn.example.com/fixture.mp4' }],
      outputPath,
    );
    assert.strictEqual(result.size, 4096);
    assert.strictEqual(result.finalUrl, 'https://cdn2.example.com/fixture.mp4');
    assert.strictEqual(calls.length, 2);
    let pinnedAddress;
    calls[0].options.lookup('cdn.example.com', {}, (_error, address) => {
      pinnedAddress = address;
    });
    assert.strictEqual(pinnedAddress, '8.8.8.8');
    assert.strictEqual(calls[0].options.servername, 'cdn.example.com');
    assert.strictEqual(calls[1].options.servername, 'cdn2.example.com');
    await assert.rejects(
      downloadToFile([{ url: 'http://127.0.0.1/blocked' }], outputPath),
      /blocked_private_address/,
    );
    assert.strictEqual(calls.length, 2, 'private URLs must be rejected before request');
  } finally {
    https.request = nativeHttpsRequest;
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
  const favicon = fs.readFileSync(path.join(ROOT_DIR, 'public/favicon.svg'));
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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk.toString()));
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));
  return { child, output };
}

async function waitForServer(baseUrl, child, output) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early (${child.exitCode}):\n${output.join('')}`);
    }
    try {
      const response = await fetch(`${baseUrl}/`);
      if (response.ok) return;
    } catch {
      // The listener may not be ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not become ready:\n${output.join('')}`);
}

async function run() {
  await runDownloaderTransportSmoke();
  await runBrowserScraperSmoke();
  const fixture = makeFixture();
  const port = 18000 + Math.floor(Math.random() * 1000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const { child, output } = startServer(fixture, port);
  let browser;

  try {
    await waitForServer(baseUrl, child, output);

    const unauthorized = await fetch(`${baseUrl}/api/media/persons`);
    assert.strictEqual(unauthorized.status, 401, 'API should require the auth token');

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    await signIn(context, baseUrl);
    const page = await context.newPage();

    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    await page.locator('#persons-grid .person-card').first().waitFor();
    assert.strictEqual(
      await page.locator('.person-card-name').first().textContent(),
      'Smoke Person',
    );

    const sidebarLabels = await page.locator('.sidebar-nav .sidebar-label').allTextContents();
    async function assertSidebar() {
      await signIn(context, baseUrl);
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForFunction(
        () => document.getElementById('unknown-count').textContent === '1',
      );
      assert.strictEqual(await page.locator('#review-count').textContent(), '3');
      await page.waitForFunction(
        () => document.getElementById('system-status-details').dataset.state !== 'loading',
      );
      assert.strictEqual(await page.locator('#auth-action-btn').isVisible(), true);
      await page.waitForFunction(
        () => document.getElementById('auth-action-btn').textContent.trim() === 'Sign out',
      );
      await page.locator('#auth-action-btn').click();
      await page.waitForFunction(
        () => document.getElementById('auth-action-btn').textContent.trim() === 'Sign in',
      );
      await page.locator('#auth-dialog').waitFor({ state: 'visible' });
      await page.locator('#auth-cancel-btn').click();
      // Signed-out data requests can reopen the dialog right away, which would
      // block a real click on the sidebar button, so trigger it from the page.
      await page.evaluate(() => document.getElementById('auth-action-btn').click());
      await page.locator('#auth-dialog').waitFor({ state: 'visible' });
      await page.locator('#auth-password').fill('fixture-password');
      await page.locator('#auth-login-btn').click();
      await page.waitForFunction(
        () => document.getElementById('auth-action-btn').textContent.trim() === 'Sign out',
      );
      assert.strictEqual(await page.locator('#auth-dialog').isVisible(), false);
      await page.waitForFunction(
        () => document.getElementById('unknown-count').textContent === '1',
      );
    }
    await assertSidebar();
    await page.goto(`${baseUrl}/person.html?id=p1`, { waitUntil: 'networkidle' });
    await assertSidebar();
    assert.deepStrictEqual(
      await page.locator('.sidebar-nav .sidebar-label').allTextContents(),
      sidebarLabels,
    );
    await page.locator('.sidebar-item[data-tab="review"]').click();
    await page.waitForURL(/tab=review/);
    await page.locator('.sidebar-item[data-tab="review"][aria-current="page"]').waitFor();
    assert.strictEqual(
      await page.locator('.sidebar-item[data-tab="review"]').getAttribute('aria-current'),
      'page',
    );
    await page.goto(`${baseUrl}/person.html?id=p1`, { waitUntil: 'networkidle' });
    const viewSelect = page.locator('#person-media-view');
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

    await context.close();
    const freshContext = await browser.newContext();
    await signIn(freshContext, baseUrl);
    const freshPage = await freshContext.newPage();
    await freshPage.goto(`${baseUrl}/person.html?id=p1`, { waitUntil: 'networkidle' });
    assert.strictEqual(
      await freshPage.locator('#person-media-view').inputValue(),
      'grid',
      'A fresh browser session should start in Grid',
    );
    await freshContext.close();

    const inboxContext = await browser.newContext();
    await signIn(inboxContext, baseUrl);
    const inboxPage = await inboxContext.newPage();
    await inboxPage.goto(`${baseUrl}/?tab=inbox`, { waitUntil: 'networkidle' });
    await inboxPage.locator('#inbox-grid .media-card').first().waitFor();
    assert.strictEqual(await inboxPage.locator('#inbox-grid .media-card').count(), 1);
    assert.strictEqual(await inboxPage.locator('#inbox-count').textContent(), '1');
    await inboxPage.locator('#inbox-grid .media-card .media-thumb').first().click();
    await inboxPage.locator('.lightbox-info').click();
    await inboxPage.locator('.lightbox-meta-provenance').waitFor({ state: 'visible' });
    await inboxPage.keyboard.press('Escape');
    assert.strictEqual(
      await inboxPage.locator('#inbox-grid .media-card').count(),
      1,
      'opening media must not review it',
    );
    await inboxPage.locator('#inbox-review-page').click();
    await inboxPage.locator('#inbox-grid .media-card').waitFor({ state: 'detached' });
    await inboxPage.locator('#inbox-filter').selectOption('reviewed');
    await inboxPage.locator('#inbox-grid .media-card').first().waitFor();
    assert.strictEqual(await inboxPage.locator('#inbox-grid .media-card').count(), 1);
    await inboxPage.reload({ waitUntil: 'networkidle' });
    assert.strictEqual(await inboxPage.locator('#inbox-filter').inputValue(), 'reviewed');
    await inboxContext.close();

    await runSidebarScenarios(browser, (context) => signIn(context, baseUrl), baseUrl);

    const reviewContext = await browser.newContext();
    await signIn(reviewContext, baseUrl);
    const reviewPage = await reviewContext.newPage();
    await reviewPage.goto(`${baseUrl}/?tab=review`, { waitUntil: 'networkidle' });
    await reviewPage.locator('#review-unknown-grid .review-person-action').waitFor();
    await reviewPage.locator('#review-unknown-grid .review-person-action').click();
    await reviewPage.locator('#review-unknown-grid .person-card').waitFor({ state: 'detached' });
    await reviewPage.waitForFunction(
      () => document.getElementById('review-count').textContent === '1',
    );
    await reviewPage.reload({ waitUntil: 'networkidle' });
    assert.strictEqual(await reviewPage.locator('#review-unknown-grid .person-card').count(), 0);
    await reviewPage.locator('#review-person-filter').selectOption('reviewed');
    await reviewPage.locator('#review-unknown-grid .review-person-action').waitFor();
    await reviewPage.locator('#review-unknown-grid .review-person-action').click();
    await reviewPage.waitForFunction(
      () => document.getElementById('review-count').textContent === '2',
    );
    await reviewContext.close();

    console.log(
      'E2E smoke passed: auth, Inbox, quality review, media layouts, mobile/collapsed sidebars, outages/recovery, and back/forward navigation.',
    );
  } finally {
    await browser?.close();
    child.kill('SIGTERM');
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
