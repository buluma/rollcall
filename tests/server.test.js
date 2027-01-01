'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { setTimeout: delay } = require('node:timers');

async function advanceTimersByTimeAsync(milliseconds) {
  if (typeof Bun === 'undefined') return jest.advanceTimersByTimeAsync(milliseconds);
  jest.advanceTimersByTime(milliseconds);
  await Promise.resolve();
  await Promise.resolve();
}

// Under Bun a single advance only fires timers that were already pending, so
// a retry chain (each timer set after the previous attempt resolves) needs
// the clock moved in steps.
async function advanceInSteps(milliseconds, step = 5000) {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += step) {
    await advanceTimersByTimeAsync(Math.min(step, milliseconds - elapsed));
  }
}

// Same reasoning as tests/tiktokRoutes.test.js: factory-mock so jest never
// has to require the real tiktokProfileScraper, whose jsdom dependency
// pulls in ESM-only transitives that jest's CJS auto-mock loader chokes on.
// These tests only exercise the face-routes/UI mounting, not TikTok.
jest.mock('../lib/tiktokClient', () => ({ resolveVideo: jest.fn() }));
jest.mock('../lib/tiktokProfileScraper', () => ({
  getProfileWithPosts: jest.fn(),
}));
jest.mock('../lib/tiktokDownload', () => ({
  downloadMedia: jest.fn(),
  removeOrphanWorkDirs: jest.fn(() => 0),
}));

describe('standalone server', () => {
  let mediaDir;
  let dataDir;
  let waitForBackgroundIndex = false;

  beforeEach(() => {
    jest.resetModules();
    waitForBackgroundIndex = false;
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-data-'));
  });

  afterEach(async () => {
    // Upload auto-indexing is detached from the HTTP response. Let it reach an
    // idle point before removing this test's SQLite directory.
    if (typeof Bun !== 'undefined' && waitForBackgroundIndex && process.env.ROLLCALL_DATA_DIR) {
      const indexer = require('../lib/faceIndexer');
      for (let attempt = 0; attempt < 500 && indexer.getStatus().running; attempt++) {
        await new Promise((resolve) => delay(resolve, 10));
      }
    }
    // config keeps the directory it saw when it was first loaded. Without one, storage opens
    // ./data, which can hold a live library.
    const envDataDir = process.env.ROLLCALL_DATA_DIR;
    const usedDataDir = envDataDir && require('../lib/config').DATA_DIR;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    delete process.env.ROLLCALL_MEDIA_DIR;
    delete process.env.ROLLCALL_DATA_DIR;
    delete process.env.INDEXER_AUTH_TOKEN;
    delete process.env.ROLLCALL_AUTH_PASSWORD_HASH;
    delete process.env.ROLLCALL_VAULT_PASSWORD_HASH;
    delete process.env.ROLLCALL_SESSION_SECRET;
    delete process.env.ROLLCALL_COOKIE_SECURE;
    delete process.env.ROLLCALL_TELEGRAM_API_ID;
    delete process.env.ROLLCALL_TELEGRAM_API_HASH;
    delete process.env.ROLLCALL_NTFY_URL;
    expect(usedDataDir).toBe(envDataDir);
  });

  it('does not mount /api/media when ROLLCALL_MEDIA_DIR is unset', async () => {
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const health = await request(app).get('/health');
    expect(health.status).toBe(200);

    const ui = await request(app).get('/');
    expect(ui.status).toBe(404);

    const persons = await request(app).get('/api/media/persons');
    expect(persons.status).toBe(404);
  });

  it('mounts /api/media but no browser UI when ROLLCALL_MEDIA_DIR is set', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    // The UI is the separate SvelteKit web service; the indexer is API-only.
    for (const page of ['/', '/index.html', '/person.html', '/app.js']) {
      expect((await request(app).get(page)).status).toBe(404);
    }
    expect((await request(app).get('/api/auth/status')).body.required).toBe(false);
    expect((await request(app).get('/api/sidebar-counts')).status).toBe(200);

    const persons = await request(app).get('/api/media/persons');
    expect(persons.status).toBe(200);
    expect(persons.body).toEqual({
      persons: [],
      total: 0,
      offset: 0,
      limit: 60,
    });
  });

  it('sends an ntfy alert when an integrity check finds a missing file', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.INDEXER_AUTH_TOKEN = 'integrity-test-token';
    fs.writeFileSync(path.join(mediaDir, 'here.jpg'), 'image');
    const alerts = [];
    let received;
    const delivered = new Promise((resolve) => (received = resolve));
    const ntfy = require('http').createServer((req, res) => {
      alerts.push([req.method, req.url, req.headers.title]);
      req.resume();
      res.end('{}');
      received();
    });
    await new Promise((resolve) => ntfy.listen(0, '127.0.0.1', resolve));
    try {
      process.env.ROLLCALL_NTFY_URL = `http://127.0.0.1:${ntfy.address().port}/topic`;
      const request = require('./helpers/nativeFetchRequest');
      const { createApp } = require('../server');
      require('../lib/mediaMeta').recordDiscoveredMedia(['here.jpg', 'gone.jpg']);
      const app = createApp();
      const scan = await request(app)
        .post('/api/media/integrity/scan')
        .set('X-Indexer-Token', 'integrity-test-token')
        .send({ verify: false });
      expect(scan.status).toBe(200);
      await delivered;
      expect(alerts).toEqual([['POST', '/topic', 'Rollcall: media files missing']]);
    } finally {
      ntfy.closeAllConnections();
      await new Promise((resolve) => ntfy.close(resolve));
    }
  });

  it('refuses to start with a malformed ntfy URL', () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.ROLLCALL_NTFY_URL = 'heimdal-alerts';
    expect(() => require('../server')).toThrow('ROLLCALL_NTFY_URL must be an http(s) ntfy topic');
  });

  it("hands an opted-in person's new download to Telegram auto-send", async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.INDEXER_AUTH_TOKEN = 'telegram-test-token';
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    process.env.ROLLCALL_TELEGRAM_API_ID = '12345';
    process.env.ROLLCALL_TELEGRAM_API_HASH = 'b'.repeat(32);
    fs.writeFileSync(path.join(mediaDir, 'alice-1.jpg'), 'image');
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        persons: [{ id: 'alice', name: 'Alice', identityHandle: '@alice' }],
        faces: [],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const logger = require('../lib/logger');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const { createApp, tiktokRouteOptions } = require('../server');
    // Imports the legacy JSON index above into SQLite, as a running server already has.
    expect(
      require('../lib/faceIndexer')
        .getPersons()
        .map((person) => person.id),
    ).toEqual(['alice']);
    const app = createApp();
    const token = 'telegram-test-token';
    const autoSendUrl = '/api/telegram/persons/alice/auto-send';

    const off = { enabled: false, vaulted: false, destination: null, destinationTitle: null };
    expect((await request(app).get(autoSendUrl).set('X-Indexer-Token', token)).body).toEqual(off);
    // A chat can only be picked while auto-send is on (RC-118).
    const early = await request(app)
      .put(`${autoSendUrl}/destination`)
      .set('X-Indexer-Token', token)
      .send({ destination: null });
    expect([early.status, early.body.code]).toEqual([409, 'AUTO_SEND_OFF']);
    const on = await request(app)
      .put(autoSendUrl)
      .set('X-Indexer-Token', token)
      .send({ enabled: true });
    expect(on.body).toEqual({ ...off, enabled: true });
    // Not signed in to Telegram: no chat list, so no chat can be picked.
    const chats = await request(app).get('/api/telegram/chats').set('X-Indexer-Token', token);
    expect([chats.status, chats.body.code]).toEqual([409, 'TELEGRAM_NOT_CONNECTED']);
    const pick = await request(app)
      .put(`${autoSendUrl}/destination`)
      .set('X-Indexer-Token', token)
      .send({ destination: '-1001' });
    expect([pick.status, pick.body.code]).toEqual([409, 'TELEGRAM_NOT_CONNECTED']);
    expect(
      (
        await request(app)
          .get('/api/telegram/persons/nobody/auto-send')
          .set('X-Indexer-Token', token)
      ).status,
    ).toBe(404);

    // Telegram is not signed in here, so each release stops at the connection
    // check: this proves the handle lookup and the opt-in, and opens no
    // connection. Indexing is stubbed to succeed.
    const faceIndexer = require('../lib/faceIndexer');
    const buildIndex = jest.spyOn(faceIndexer, 'buildIndex').mockResolvedValue({ ok: true });
    const sqliteStore = require('../lib/sqliteStore');
    const pending = () => sqliteStore.listAll('telegram-auto-pending').map((entry) => entry.urls);
    const settle = async () => {
      for (let i = 0; i < 50 && buildIndex.mock.calls.length === 0; i++)
        await new Promise((resolve) => delay(resolve, 10));
      for (let i = 0; i < 50 && pending().length; i++)
        await new Promise((resolve) => delay(resolve, 10));
    };
    const download = (handle) =>
      tiktokRouteOptions().onDownloaded([
        { url: '/media-files/alice-1.jpg', type: 'image', sourceHandle: handle },
      ]);

    // Nobody in the Vault: indexing cannot capture the file, so it goes at once.
    download('@Alice');
    expect(pending()).toEqual([]);
    expect(warn).toHaveBeenCalledWith('telegram.autoSendNotConnected (1 file(s))');
    await settle();

    // Someone in the Vault: the post waits until indexing has run Vault capture.
    require('../lib/vaultStore').setPersonMembership('bob', 'Bob', [], true, ['@bob']);
    warn.mockClear();
    buildIndex.mockClear();
    download('@Alice');
    expect(pending()).toEqual([['/media-files/alice-1.jpg']]);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('telegram.autoSend'));
    await settle();
    expect(pending()).toEqual([]);
    expect(warn).toHaveBeenCalledWith('telegram.autoSendNotConnected (1 file(s))');

    // A download from a handle nobody opted in is left alone.
    warn.mockClear();
    buildIndex.mockClear();
    download('@someone-else');
    expect(pending()).toEqual([]);
    await settle();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('telegram.autoSend'));
    buildIndex.mockRestore();
    warn.mockRestore();
  });

  it('mounts Send to Telegram behind auth and only accepts library files', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.INDEXER_AUTH_TOKEN = 'telegram-test-token';
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    process.env.ROLLCALL_TELEGRAM_API_ID = '12345';
    process.env.ROLLCALL_TELEGRAM_API_HASH = 'b'.repeat(32);
    fs.writeFileSync(path.join(mediaDir, 'clip.jpg'), 'image');
    fs.writeFileSync(path.join(dataDir, 'outside.jpg'), 'image');
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();
    const token = 'telegram-test-token';

    expect((await request(app).get('/api/telegram/status')).status).toBe(401);
    const status = await request(app).get('/api/telegram/status').set('X-Indexer-Token', token);
    expect(status.body).toEqual({
      configured: true,
      account: 'disconnected',
      delivery: null,
      qr: null,
      error: null,
      destination: 'Saved Messages',
      vaultLocked: false,
      jobs: [],
    });
    const send = (url) =>
      request(app)
        .post('/api/telegram/send')
        .set('X-Indexer-Token', token)
        .send({ urls: [url] });
    expect((await send('/media-files/clip.jpg')).body.code).toBe('TELEGRAM_NOT_CONNECTED');
    for (const url of [
      '/media-files/../outside.jpg',
      '/media-files/%2e%2e/outside.jpg',
      '/media-files/.rollcall/x.jpg',
      '/api/media/thumb/clip.jpg',
    ]) {
      expect((await send(url)).body.code).toBe('NOT_FOUND');
    }
    expect(fs.existsSync(path.join(dataDir, '.telegram-session'))).toBe(false);
  });

  it('supports browser sessions while requiring CSRF on state changes', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_AUTH_PASSWORD_HASH = hashPassword('correct horse');
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    await expect(await request(app).get('/api/auth/status')).toMatchObject({
      status: 200,
      body: { configured: true, authenticated: false },
    });
    expect((await request(app).get('/api/media/persons')).status).toBe(401);
    expect((await request(app).get('/api/sidebar-counts')).status).toBe(401);
    expect((await request(app).post('/api/auth/login').send({ password: 'wrong' })).status).toBe(
      401,
    );

    const agent = request.agent(app);
    const login = await agent.post('/api/auth/login').send({ password: 'correct horse' });
    expect(login.status).toBe(200);
    const csrfCookie = login.headers['set-cookie'].find((cookie) =>
      cookie.startsWith('rollcall_csrf='),
    );
    const csrf = decodeURIComponent(csrfCookie.split(';', 1)[0].split('=')[1]);

    expect((await agent.get('/api/media/persons')).status).toBe(200);
    expect((await agent.get('/api/sidebar-counts')).status).toBe(200);
    expect((await agent.post('/api/media/index-faces').send({})).status).toBe(403);
    expect(
      (await agent.post('/api/media/index-faces').set('X-Rollcall-CSRF', csrf).send({})).status,
    ).toBe(200);
  });

  it('requires CSRF to accept changed integrity findings', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_AUTH_PASSWORD_HASH = hashPassword('correct horse');
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const agent = request.agent(createApp());
    const login = await agent.post('/api/auth/login').send({ password: 'correct horse' });
    const csrfCookie = login.headers['set-cookie'].find((cookie) =>
      cookie.startsWith('rollcall_csrf='),
    );
    const csrf = decodeURIComponent(csrfCookie.split(';', 1)[0].split('=')[1]);
    const accept = () => agent.post('/api/media/integrity/accept');
    expect((await accept().send({ completedAt: 1 })).status).toBe(403);
    const stale = await accept().set('X-Rollcall-CSRF', csrf).send({ completedAt: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/Refresh/);
  });

  it('reports how a caller is authenticated, including token auth', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_AUTH_PASSWORD_HASH = hashPassword('correct horse');
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    process.env.INDEXER_AUTH_TOKEN = 'status-test-token';
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    await expect(await request(app).get('/api/auth/status')).toMatchObject({
      body: { configured: true, authenticated: false, via: null },
    });
    await expect(
      await request(app).get('/api/auth/status').set('X-Indexer-Token', 'status-test-token'),
    ).toMatchObject({ body: { configured: true, authenticated: true, via: 'token' } });
    // Password auth is configured, so a token cookie must not authenticate a browser.
    await expect(
      await request(app).get('/api/auth/status').set('Cookie', 'indexer_token=status-test-token'),
    ).toMatchObject({ body: { authenticated: false, via: null } });
    expect(
      (
        await request(app)
          .get('/api/media/persons')
          .set('Cookie', 'indexer_token=status-test-token')
      ).status,
    ).toBe(401);
    expect(
      (await request(app).get('/api/media/persons').set('X-Indexer-Token', 'status-test-token'))
        .status,
    ).toBe(200);
    await expect(
      await request(app).get('/api/auth/status').set('X-Indexer-Token', 'wrong'),
    ).toMatchObject({ body: { authenticated: false, via: null } });

    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ password: 'correct horse' });
    await expect(await agent.get('/api/auth/status')).toMatchObject({
      body: { authenticated: true, via: 'session' },
    });
  });

  it('still accepts the token cookie when browser password auth is not configured', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.INDEXER_AUTH_TOKEN = 'cookie-test-token';
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    expect((await request(app).get('/api/sidebar-counts')).status).toBe(401);
    await expect(await request(app).get('/api/auth/status')).toMatchObject({
      body: { configured: false, required: true, authenticated: false },
    });
    expect(
      (await request(app).get('/api/sidebar-counts').set('X-Indexer-Token', 'cookie-test-token'))
        .status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/media/persons')
          .set('Cookie', 'indexer_token=cookie-test-token')
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/sidebar-counts')
          .set('Cookie', 'indexer_token=cookie-test-token')
      ).status,
    ).toBe(200);
    await expect(
      await request(app).get('/api/auth/status').set('Cookie', 'indexer_token=cookie-test-token'),
    ).toMatchObject({ body: { configured: false, authenticated: true, via: 'token' } });
  });

  it('uploads browser media into the media dir', async () => {
    waitForBackgroundIndex = true;
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );

    const res = await request(app)
      .post('/api/media/upload')
      .attach('files', tinyPng, 'holiday photo.png');

    expect(res.status).toBe(201);
    expect(res.body.total).toBe(1);
    expect(res.body.uploaded[0]).toMatchObject({ type: 'image' });
    const uploaded = fs.readdirSync(mediaDir);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]).toMatch(/^holiday_photo-[0-9a-f-]+\.png$/);

    // A vault upload has no TikTok post date, so it must get a createdAt
    // stamped from the upload itself — otherwise the media grid's
    // date-header grouping treats it as dateless and renders it floating
    // above every date section instead of grouped under one.
    const beforeUpload = Math.floor(Date.now() / 1000) - 5;
    const uploadedList = await request(app).get('/api/media/media-list?vault=vaulted');
    expect(uploadedList.body.files[0].createdAt).toBeGreaterThanOrEqual(beforeUpload);
    expect(uploadedList.body.files[0].provenance).toMatchObject({
      method: 'upload',
      arrivalBasis: 'imported',
      originalName: 'holiday photo.png',
      importJobId: expect.any(String),
    });
    expect(uploadedList.body.files[0].provenance.arrivedAt).toBeGreaterThanOrEqual(beforeUpload);

    const vault = await request(app).get('/api/media/vault/items');
    expect(vault.status).toBe(200);
    expect(vault.body.items[0]).toMatchObject({
      originalName: 'holiday photo.png',
      type: 'image',
    });
    expect(vault.body.items[0]).not.toHaveProperty('storageName');
    expect(vault.body.items[0]).not.toHaveProperty('trashName');
    expect(['queued', 'indexing', 'indexed', 'failed']).toContain(vault.body.items[0].indexStatus);

    const mediaUrl = res.body.uploaded[0].url;
    const deleted = await request(app).delete('/api/media/media').send({ url: mediaUrl });
    expect(deleted.status).toBe(200);
    expect(fs.readdirSync(mediaDir)).toHaveLength(0);

    const deletedVault = await request(app).get('/api/media/vault/items?deleted=true');
    expect(deletedVault.body.items).toHaveLength(1);
    const restored = await request(app).post(
      `/api/media/vault/items/${encodeURIComponent(vault.body.items[0].id)}/restore`,
    );
    expect(restored.status).toBe(200);
    expect(restored.body.item).not.toHaveProperty('storageName');
    expect(fs.readdirSync(mediaDir)).toHaveLength(1);

    const duplicate = await request(app)
      .post('/api/media/upload')
      .attach('files', tinyPng, 'same-content.png');
    expect(duplicate.status).toBe(201);
    expect(duplicate.body.uploaded[0].duplicate).toBe(true);
    expect(fs.readdirSync(mediaDir)).toHaveLength(1);

    fs.writeFileSync(path.join(mediaDir, 'legacy.jpg'), 'legacy bytes');
    const vaulted = await request(app).get('/api/media/media-list?vault=vaulted');
    expect(vaulted.status).toBe(200);
    expect(vaulted.body.total).toBe(1);
    expect(vaulted.body.vaultCounts).toEqual({ vaulted: 1, unvaulted: 1 });
    expect(vaulted.body.files[0].vaultId).toBeDefined();

    const unvaulted = await request(app).get('/api/media/media-list?vault=unvaulted');
    expect(unvaulted.status).toBe(200);
    expect(unvaulted.body.total).toBe(1);
    expect(unvaulted.body.files[0].url).toBe('/media-files/legacy.jpg');
    expect((await request(app).get('/api/media/media-list?vault=bogus')).status).toBe(400);

    const adopted = await request(app)
      .post('/api/media/vault/adopt')
      .send({ urls: ['/media-files/legacy.jpg'] });
    expect(adopted.status).toBe(201);
    expect(adopted.body.adopted).toMatchObject([{ url: '/media-files/legacy.jpg', type: 'image' }]);
    expect(fs.readFileSync(path.join(mediaDir, 'legacy.jpg'), 'utf8')).toBe('legacy bytes');
    expect((await request(app).get('/api/media/media-list?vault=unvaulted')).body.total).toBe(0);
  });

  it('/api/media/media-list reflects the media dir without needing a scan', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(mediaDir, 'a photo #1.jpg'), 'bytes');
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const res = await request(app).get('/api/media/media-list');

    expect(res.status).toBe(200);
    expect(res.body.files).toMatchObject([
      { url: '/media-files/a%20photo%20%231.jpg', type: 'image' },
    ]);
    expect(res.body).toMatchObject({ total: 1, offset: 0, limit: 60 });
  });

  it('paginates new arrivals and explicitly changes durable review state', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(mediaDir, 'legacy.jpg'), 'legacy');
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();
    expect((await request(app).get('/api/media/media-list?inbox=all')).body.total).toBe(0);
    fs.writeFileSync(path.join(mediaDir, 'first.jpg'), 'one');
    fs.writeFileSync(path.join(mediaDir, 'second.jpg'), 'two');
    const first = await request(app).get(
      '/api/media/media-list?inbox=unreviewed&vault=unvaulted&limit=1',
    );
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ total: 2, limit: 1, offset: 0 });
    expect(first.body.files[0].provenance.arrivalBasis).toBe('discovered');
    const next = await request(app).get(
      '/api/media/media-list?inbox=unreviewed&vault=unvaulted&limit=1&offset=1',
    );
    expect(next.body.files).toHaveLength(1);
    const url = first.body.files[0].url;
    const marked = await request(app)
      .post('/api/media/inbox/review')
      .send({ urls: [url] });
    expect(marked.body).toEqual({ updated: 1, reviewed: true });
    expect((await request(app).get('/api/media/media-list?inbox=unreviewed')).body.total).toBe(1);
    expect((await request(app).get('/api/media/media-list?inbox=reviewed')).body.total).toBe(1);
    expect((await request(app).get('/api/sidebar-counts')).body.inbox).toBe(1);
    const again = await request(app)
      .post('/api/media/inbox/review')
      .send({ urls: [url], reviewed: false });
    expect(again.body).toEqual({ updated: 1, reviewed: false });
    expect((await request(app).get('/api/media/media-list?inbox=unreviewed')).body.total).toBe(2);
    expect(
      (
        await request(app)
          .post('/api/media/inbox/review')
          .send({ urls: ['/media-files/legacy.jpg'] })
      ).status,
    ).toBe(400);
    expect((await request(app).get('/api/media/media-list?inbox=bogus')).status).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/media/inbox/review')
          .send({ urls: ['x'], reviewed: 'yes' })
      ).status,
    ).toBe(400);
  });

  it('DELETE /api/media/media removes the file from disk and out of media-list', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(mediaDir, 'a.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'b.jpg'), 'bytes');
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const res = await request(app).delete('/api/media/media').send({ url: '/media-files/a.jpg' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(fs.existsSync(path.join(mediaDir, 'a.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(mediaDir, 'b.jpg'))).toBe(true);

    const list = await request(app).get('/api/media/media-list');
    expect(list.body.files).toMatchObject([{ url: '/media-files/b.jpg', type: 'image' }]);
  });

  // Regression: server.js's createFaceRoutes() call wired deleteMediaFile
  // (singular) but not deleteMediaFiles (plural) — the batch route in
  // lib/faceRoutes.js only mounts for real when the latter is supplied,
  // so DELETE /api/media/batch 501'd on the actual standalone server
  // despite faceIndexer.deleteMediaFiles existing and being unit-tested.
  it('DELETE /api/media/batch removes multiple files from disk and out of media-list', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(mediaDir, 'a.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'b.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'c.jpg'), 'bytes');
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const res = await request(app)
      .delete('/api/media/batch')
      .send({ urls: ['/media-files/a.jpg', '/media-files/b.jpg'] });

    expect(res.status).toBe(200);
    expect(fs.existsSync(path.join(mediaDir, 'a.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(mediaDir, 'b.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(mediaDir, 'c.jpg'))).toBe(true);

    const list = await request(app).get('/api/media/media-list');
    expect(list.body.files).toMatchObject([{ url: '/media-files/c.jpg', type: 'image' }]);
  });

  it('DELETE /api/media/media 400s without a url, and for a path escaping the media dir', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const noUrl = await request(app).delete('/api/media/media').send({});
    expect(noUrl.status).toBe(400);

    const traversal = await request(app)
      .delete('/api/media/media')
      .send({ url: '/media-files/../../etc/passwd' });
    expect(traversal.status).toBe(400);
  });

  it('/api/media/media-list paginates via ?limit=&offset=, clamped to sane bounds', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(mediaDir, `photo-${i}.jpg`), 'bytes');
    }
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const page1 = await request(app).get('/api/media/media-list?limit=2&offset=0');
    expect(page1.body.files).toHaveLength(2);
    expect(page1.body).toMatchObject({ total: 5, offset: 0, limit: 2 });

    const page2 = await request(app).get('/api/media/media-list?limit=2&offset=2');
    expect(page2.body.files).toHaveLength(2);
    expect(page2.body.files[0].url).not.toBe(page1.body.files[0].url);

    // Bogus/oversized limit clamps rather than erroring or returning
    // everything unbounded.
    const clamped = await request(app).get('/api/media/media-list?limit=99999');
    expect(clamped.body.limit).toBe(200);
  });

  it('/api/media/persons paginates and filters by ?search=', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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
          { id: 'p1', name: 'Alice', faceCount: 1 },
          { id: 'p2', name: 'Bob', faceCount: 1 },
          { id: 'p3', name: 'Alicia', faceCount: 1 },
        ],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const page1 = await request(app).get('/api/media/persons?limit=2&offset=0');
    expect(page1.body.persons.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(page1.body).toMatchObject({ total: 3, offset: 0, limit: 2 });

    const page2 = await request(app).get('/api/media/persons?limit=2&offset=2');
    expect(page2.body.persons.map((p) => p.id)).toEqual(['p3']);

    const searched = await request(app).get('/api/media/persons?search=Alic');
    expect(searched.body.persons.map((p) => p.id).sort()).toEqual(['p1', 'p3']);
    expect(searched.body.total).toBe(2);

    // A repeated ?search= key parses to an array, not a string — must
    // 400 rather than 500ing on `.trim is not a function`.
    const duplicateKey = await request(app).get('/api/media/persons?search=a&search=b');
    expect(duplicateKey.status).toBe(400);
  });

  it('/api/media/persons filters by ?minCount= (hiding singleton persons)', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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
          { id: 'p1', name: 'Solo', faceCount: 1 },
          { id: 'p2', name: 'Pair', faceCount: 2 },
          { id: 'p3', name: 'Many', faceCount: 5 },
        ],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const filtered = await request(app).get('/api/media/persons?minCount=2');
    expect(filtered.body.persons.map((p) => p.id).sort()).toEqual(['p2', 'p3']);
    expect(filtered.body.total).toBe(2);

    const unfiltered = await request(app).get('/api/media/persons');
    expect(unfiltered.body.total).toBe(3);

    const invalid = await request(app).get('/api/media/persons?minCount=nope');
    expect(invalid.status).toBe(400);
  });

  it('/api/media/persons?sort=count orders by face count descending; default order is unchanged', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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
          { id: 'p1', name: 'Solo', faceCount: 1 },
          { id: 'p2', name: 'Many', faceCount: 5 },
          { id: 'p3', name: 'Pair', faceCount: 2 },
        ],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const sorted = await request(app).get('/api/media/persons?sort=count');
    expect(sorted.body.persons.map((p) => p.id)).toEqual(['p2', 'p3', 'p1']);

    // Opt-in only — the default (insertion) order from the fixture above
    // must survive unchanged when ?sort= isn't passed.
    const unsorted = await request(app).get('/api/media/persons');
    expect(unsorted.body.persons.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);

    const invalid = await request(app).get('/api/media/persons?sort=nope');
    expect(invalid.status).toBe(400);
  });

  it('/api/media/persons?sort=latest orders by newest attached media', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(mediaDir, 'older.jpg'), 'older');
    fs.writeFileSync(path.join(mediaDir, 'newer.jpg'), 'newer');
    fs.utimesSync(path.join(mediaDir, 'older.jpg'), 100, 100);
    fs.utimesSync(path.join(mediaDir, 'newer.jpg'), 200, 200);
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
          { id: 'p1', name: 'Older', faceCount: 10, mediaUrls: ['/media-files/older.jpg'] },
          { id: 'p2', name: 'Newer', faceCount: 1, mediaUrls: ['/media-files/newer.jpg'] },
        ],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const sorted = await request(app).get('/api/media/persons?sort=latest');
    expect(sorted.body.persons.map((p) => p.id)).toEqual(['p2', 'p1']);
  });

  it('/api/media/persons?sort=added orders by when media arrived, not the post date', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    for (const name of ['old-post.jpg', 'new-post.jpg', 'legacy-new.jpg', 'legacy-old.jpg']) {
      fs.writeFileSync(path.join(mediaDir, name), name);
    }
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
          { id: 'legacyOld', faceCount: 2, mediaUrls: ['/media-files/legacy-old.jpg'] },
          { id: 'newPost', faceCount: 2, mediaUrls: ['/media-files/new-post.jpg'] },
          { id: 'legacyNew', faceCount: 2, mediaUrls: ['/media-files/legacy-new.jpg'] },
          { id: 'oldPost', faceCount: 2, mediaUrls: ['/media-files/old-post.jpg'] },
        ],
      }),
    );
    const mediaMeta = require('../lib/mediaMeta');
    // A 2023 post downloaded today must rank above a 2026 post downloaded earlier.
    mediaMeta.setMediaMeta('old-post.jpg', { createdAt: 1_700_000_000 });
    mediaMeta.recordImport('old-post.jpg', { method: 'download', arrivedAt: 2_000 });
    mediaMeta.setMediaMeta('new-post.jpg', { createdAt: 1_790_000_000 });
    mediaMeta.recordImport('new-post.jpg', { method: 'download', arrivedAt: 1_000 });
    // Files from before arrival tracking have no arrival time; they follow,
    // in latest-media order.
    mediaMeta.setMediaMeta('legacy-new.jpg', { createdAt: 1_600_000_000 });
    mediaMeta.setMediaMeta('legacy-old.jpg', { createdAt: 1_500_000_000 });
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const sorted = await request(app).get('/api/media/persons?sort=added');
    expect(sorted.status).toBe(200);
    expect(sorted.body.persons.map((p) => p.id)).toEqual([
      'oldPost',
      'newPost',
      'legacyNew',
      'legacyOld',
    ]);
  });

  it('PATCH /api/media/persons/:id with {favorite:true} toggles person favorite (regardless of the value sent), 404s on an unknown id', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [],
        persons: [{ id: 'p1', name: 'Alice', faceCount: 1, mediaUrls: [] }],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const on = await request(app).patch('/api/media/persons/p1').send({ favorite: true });
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ success: true, favorite: true });

    // Toggle-only, like the media favorites route — the value itself is
    // ignored, only presence of the field matters.
    const off = await request(app).patch('/api/media/persons/p1').send({ favorite: false });
    expect(off.body).toEqual({ success: true, favorite: false });

    const missing = await request(app)
      .patch('/api/media/persons/does-not-exist')
      .send({ favorite: true });
    expect(missing.status).toBe(404);
  });

  it('/api/media/persons?favoritesOnly=true filters to favorited persons', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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
          { id: 'p1', name: 'Alice', faceCount: 1, mediaUrls: [] },
          { id: 'p2', name: 'Bob', faceCount: 1, mediaUrls: [] },
        ],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    await request(app).patch('/api/media/persons/p1').send({ favorite: true });

    const filtered = await request(app).get('/api/media/persons?favoritesOnly=true');
    expect(filtered.body.persons.map((p) => p.id)).toEqual(['p1']);
    expect(filtered.body.total).toBe(1);

    const unfiltered = await request(app).get('/api/media/persons');
    expect(unfiltered.body.total).toBe(2);
  });

  it('/api/media/persons-names returns every person as {id,name,faceUrl,count}, unpaginated', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const many = Array.from({ length: 201 }, (_, i) => ({
      id: `p${i}`,
      name: `Person ${i}`,
      faceCount: 1,
    }));
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [],
        persons: many,
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const res = await request(app).get('/api/media/persons-names');
    expect(res.status).toBe(200);
    // Past the DEFAULT_PAGE_SIZE (60) and MAX_PAGE_SIZE (200) /persons
    // clamps to — this route is intentionally unpaginated.
    expect(res.body.persons).toHaveLength(201);
    // faceUrl and count feed the person picker's thumbnails and face counts.
    expect(res.body.persons[0]).toEqual({ id: 'p0', name: 'Person 0', faceUrl: null, count: 1 });
  });

  it('/api/media/persons/:id returns the person with mediaUrls resolved to {url,type}, 404s if missing', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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
          {
            id: 'p1',
            name: 'Alice',
            faceCount: 2,
            confidence: 0.5,
            mediaUrls: ['/media-files/clip.mp4', '/media-files/a%20photo%20%231.jpg'],
          },
        ],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const fromSlug = await request(app).get('/api/media/persons/alice?by=path');
    expect(fromSlug.status).toBe(200);
    expect(fromSlug.body).toMatchObject({ id: 'p1', slug: 'alice' });
    const res = await request(app).get('/api/media/persons/p1');
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Alice');
    expect(res.body.files).toEqual([
      { url: '/media-files/clip.mp4', type: 'video' },
      { url: '/media-files/a%20photo%20%231.jpg', type: 'image' },
    ]);

    const missing = await request(app).get('/api/media/persons/does-not-exist');
    expect(missing.status).toBe(404);
  });

  it("/api/media/persons/:id surfaces identityHandle/sourceHandles — the client's canonical-handle source", async () => {
    // person.js prefers identityHandle over scanning its own files for the
    // first author handle (arbitrary/file-order-dependent for a person
    // merged out of a second handle) — this only works if the route
    // actually forwards the field getPersonWithFaces() returns, which it
    // does explicitly rather than spreading the person object.
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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
          {
            id: 'p1',
            name: '@handled',
            faceCount: 1,
            mediaUrls: [],
            identityHandle: '@handled',
            sourceHandles: ['@handled'],
          },
          { id: 'p2', name: 'Handleless', faceCount: 1, mediaUrls: [] },
        ],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const handled = await request(app).get('/api/media/persons/p1');
    expect(handled.body.identityHandle).toBe('@handled');
    expect(handled.body.sourceHandles).toEqual(['@handled']);

    const handleless = await request(app).get('/api/media/persons/p2');
    expect(handleless.body.identityHandle).toBeNull();
    expect(handleless.body.sourceHandles).toEqual([]);
  });

  it('enriches /api/media/persons/:id files and /api/media/media-list with stored mediaMeta', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(mediaDir, 'clip.mp4'), 'bytes');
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
          {
            id: 'p1',
            name: 'Alice',
            faceCount: 1,
            mediaUrls: ['/media-files/clip.mp4'],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'media-meta.json'),
      JSON.stringify({
        'clip.mp4': {
          author: 'Example Creator Studio',
          authorHandle: '@example.creator',
          authorAvatarUrl: '/api/media/media-thumbs/x-avatar.jpg',
          coverUrl: '/api/media/media-thumbs/x-cover.jpg',
          createdAt: 1783279226,
          description: 'a caption',
          stats: {
            likes: 5,
            plays: 10,
            shares: 1,
            comments: 2,
            downloads: 0,
            collects: 0,
          },
        },
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const expectedFile = {
      url: '/media-files/clip.mp4',
      type: 'video',
      coverUrl: '/api/media/media-thumbs/x-cover.jpg',
      createdAt: 1783279226,
      author: {
        name: 'Example Creator Studio',
        handle: '@example.creator',
        avatarUrl: '/api/media/media-thumbs/x-avatar.jpg',
      },
      stats: {
        likes: 5,
        plays: 10,
        shares: 1,
        comments: 2,
        downloads: 0,
        collects: 0,
      },
      description: 'a caption',
    };

    const person = await request(app).get('/api/media/persons/p1');
    expect(person.body.files).toEqual([{ ...expectedFile, size: 'bytes'.length }]);

    const list = await request(app).get('/api/media/media-list');
    expect(list.body.files).toMatchObject([expectedFile]);
  });

  it('serves cover/avatar thumbnails at /api/media/media-thumbs/*', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const thumbsDir = path.join(dataDir, '.media-thumbs');
    fs.mkdirSync(thumbsDir, { recursive: true });
    fs.writeFileSync(path.join(thumbsDir, 'x-cover.jpg'), 'fake-jpeg-bytes');
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const res = await request(app).get('/api/media/media-thumbs/x-cover.jpg');
    expect(res.status).toBe(200);
    expect(Buffer.from(res.body).toString()).toBe('fake-jpeg-bytes');
  });

  it('gates /api/media and /media-files behind INDEXER_AUTH_TOKEN', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.INDEXER_AUTH_TOKEN = 'secret123';
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const noToken = await request(app).get('/api/media/persons');
    expect(noToken.status).toBe(401);

    const withToken = await request(app)
      .get('/api/media/persons')
      .set('X-Indexer-Token', 'secret123');
    expect(withToken.status).toBe(200);

    fs.writeFileSync(path.join(mediaDir, 'photo.jpg'), 'fake-image-bytes');

    const mediaNoToken = await request(app).get('/media-files/photo.jpg');
    expect(mediaNoToken.status).toBe(401);

    const mediaWithToken = await request(app)
      .get('/media-files/photo.jpg')
      .set('X-Indexer-Token', 'secret123');
    expect(mediaWithToken.status).toBe(200);
  });

  it('also accepts the token via cookie, for <img>/<video> requests that cannot set headers', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.INDEXER_AUTH_TOKEN = 'secret123';
    fs.writeFileSync(path.join(mediaDir, 'photo.jpg'), 'fake-image-bytes');
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const wrongCookie = await request(app)
      .get('/media-files/photo.jpg')
      .set('Cookie', 'indexer_token=wrong');
    expect(wrongCookie.status).toBe(401);

    const rightCookie = await request(app)
      .get('/media-files/photo.jpg')
      .set('Cookie', 'indexer_token=secret123');
    expect(rightCookie.status).toBe(200);
  });

  it('protects vault metadata with the same token as private media', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.INDEXER_AUTH_TOKEN = 'secret123';
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    expect((await request(app).get('/api/media/vault/items')).status).toBe(401);
    expect(
      (await request(app).get('/api/media/vault/items').set('X-Indexer-Token', 'secret123')).status,
    ).toBe(200);
  });

  // A second, independent password gate on top of the main auth session —
  // vaulted items (and their raw files) must stay hidden from every read
  // path until this is unlocked, not just refuse the one endpoint that
  // lists them.
  it('gates vaulted media behind ROLLCALL_VAULT_PASSWORD_HASH, independent of the main session', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_VAULT_PASSWORD_HASH = hashPassword('vault secret');
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );

    const uploaded = await request(app)
      .post('/api/media/upload')
      .attach('files', tinyPng, 'secret.png');
    const fileUrl = uploaded.body.uploaded[0].url;
    expect(
      (await request(app).get('/api/media/media-list?inbox=unreviewed&vault=vaulted')).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/media/inbox/review')
          .send({ urls: [fileUrl] })
      ).status,
    ).toBe(403);
    expect((await request(app).get('/api/sidebar-counts')).body.inbox).toBe(0);

    expect((await request(app).get('/api/vault/status')).body).toEqual({
      configured: true,
      unlocked: false,
    });

    // Every vault read path stays blocked while locked — the vault grid
    // (?vault=vaulted), the recently-deleted panel, and the raw file itself
    // (a cached thumbnail URL or browser history entry must not still work).
    expect((await request(app).get('/api/media/media-list?vault=vaulted')).status).toBe(403);
    expect((await request(app).get('/api/media/vault/items')).status).toBe(403);
    expect((await request(app).get(fileUrl)).status).toBe(403);

    // The unfiltered list must not leak the vaulted file or its count either.
    const unfiltered = await request(app).get('/api/media/media-list');
    expect(unfiltered.body.files).toEqual([]);
    expect(unfiltered.body.vaultCounts).toEqual({ vaulted: 0, unvaulted: 0 });

    expect((await request(app).post('/api/vault/unlock').send({ password: 'wrong' })).status).toBe(
      401,
    );

    const agent = request.agent(app);
    const unlock = await agent.post('/api/vault/unlock').send({ password: 'vault secret' });
    expect(unlock.body).toEqual({ unlocked: true });

    expect((await agent.get('/api/vault/status')).body).toEqual({
      configured: true,
      unlocked: true,
    });
    expect((await agent.get('/api/media/media-list?vault=vaulted')).body.files).toHaveLength(1);
    expect((await agent.get('/api/media/vault/items')).body.items).toHaveLength(1);
    expect((await agent.get(fileUrl)).status).toBe(200);

    // A stale token/cookie from a different unlock cannot be reused as this
    // one — a plain GET without the agent's cookie jar must still be locked.
    expect((await request(app).get(fileUrl)).status).toBe(403);

    const lock = await agent.post('/api/vault/lock');
    expect(lock.body).toEqual({ unlocked: false });
    expect((await agent.get('/api/media/vault/items')).status).toBe(403);
  });

  it('marks people with Vault files only while the Vault is unlocked', async () => {
    delete process.env.INDEXER_AUTH_TOKEN;
    delete process.env.ROLLCALL_AUTH_PASSWORD_HASH;
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_VAULT_PASSWORD_HASH = hashPassword('vault secret');
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    const person = (id, files) => ({
      id,
      name: id,
      mediaUrls: files.map((f) => `/media-files/${f}`),
    });
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        persons: [
          person('hidden', ['v1.jpg']),
          person('mixed', ['v2.jpg', 'l1.jpg']),
          person('open', ['l2.jpg']),
        ],
        faces: [],
      }),
    );
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const vaultStore = require('../lib/vaultStore');
    for (const storageName of ['v1.jpg', 'v2.jpg'])
      vaultStore.createItem({ storageName, type: 'image' });
    const agent = request.agent(createApp());
    const marks = async () =>
      (await agent.get('/api/media/persons')).body.persons.map((p) => [p.id, p.vaultShare]);

    expect(await marks()).toEqual([
      ['mixed', undefined],
      ['open', undefined],
    ]);
    const filtered = async (vault) => {
      const res = await agent.get(`/api/media/persons?vault=${vault}`);
      return res.status === 200 ? [res.body.total, res.body.persons.map((p) => p.id)] : res.status;
    };
    // Locked, the filter must not tell which people have Vault files.
    expect(await filtered('only')).toBe(403);
    expect(await filtered('hide')).toEqual([2, ['mixed', 'open']]);
    await agent.post('/api/vault/unlock').send({ password: 'vault secret' });
    expect(await marks()).toEqual([
      ['hidden', 'all'],
      ['mixed', 'some'],
      ['open', undefined],
    ]);
    expect(await filtered('only')).toEqual([1, ['hidden']]);
    expect(await filtered('hide')).toEqual([2, ['mixed', 'open']]);
    expect(await filtered('nope')).toBe(400);
  });

  it('moves a person and their existing media into and out of the locked Vault', async () => {
    delete process.env.INDEXER_AUTH_TOKEN;
    delete process.env.ROLLCALL_AUTH_PASSWORD_HASH;
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_VAULT_PASSWORD_HASH = hashPassword('vault secret');
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    const linked = '/media-files/linked.jpg';
    const authored = '/media-files/authored.jpg';
    const unrelated = '/media-files/unrelated.jpg';
    const cover = '/api/media/face/p1.jpg';
    const { thumbFilename } = require('../lib/thumbnailer');
    const gridThumb = '/api/media/media-thumbs/' + thumbFilename('linked.jpg');
    const putPath = '/api/media/vault/persons/p1';
    const { set } = require('../lib/sqliteStore');
    set('face-index', {
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexedUrls: [linked],
      favorites: [linked],
      faces: [],
      persons: [
        { id: 'p1', name: 'Alice', faceUrl: cover, mediaUrls: [linked], identityHandle: '@Alice' },
      ],
    });
    for (const url of [linked, authored, unrelated]) {
      fs.writeFileSync(path.join(mediaDir, path.basename(url)), 'media bytes');
    }
    for (const [dir, url] of [
      ['.rollcall', cover],
      ['.media-thumbs', gridThumb],
    ]) {
      fs.mkdirSync(path.join(dataDir, dir));
      fs.writeFileSync(path.join(dataDir, dir, path.basename(url)), 'thumbnail bytes');
    }
    require('../lib/mediaMeta').setMediaMeta('authored.jpg', { authorHandle: '@alice' });
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();
    const locked = request(app);
    const agent = request.agent(app);
    expect((await locked.put(putPath).send({ vaulted: true })).status).toBe(403);
    expect((await agent.post('/api/vault/unlock').send({ password: 'vault secret' })).status).toBe(
      200,
    );
    expect((await agent.put(putPath).send({ vaulted: true })).body).toEqual({
      vaulted: true,
      total: 2,
    });
    expect((await agent.get('/api/media/vault/persons')).body.persons).toEqual([
      { id: 'p1', name: 'Alice', slug: 'alice' },
    ]);
    expect((await agent.get('/api/media/persons')).body.persons).toEqual([]);
    expect(
      (await agent.get('/api/media/persons/p1')).body.files.map(({ url }) => url).sort(),
    ).toEqual([authored, linked]);
    const bySlug = await agent.get('/api/media/persons/alice?by=path');
    expect(bySlug.body).toMatchObject({ id: 'p1', slug: 'alice', vaulted: true });
    expect((await agent.get('/api/media/persons/alice')).status).toBe(404);
    expect((await locked.get('/api/media/persons-names')).body.persons).toEqual([]);
    expect((await locked.get('/api/media/favorites')).body.favorites).toEqual([]);
    for (const url of [
      linked,
      cover,
      gridThumb,
      '/api/media/persons/p1',
      '/api/media/vault/persons',
    ]) {
      expect((await locked.get(url)).status).toBe(403);
      expect((await agent.get(url)).status).toBe(200);
    }
    // Slugs are guessable names, so a locked slug lookup must look exactly
    // like an unknown one rather than confirm that a vaulted person exists.
    const lockedSlug = await locked.get('/api/media/persons/alice?by=path');
    const unknownSlug = await locked.get('/api/media/persons/nobody?by=path');
    expect(lockedSlug.status).toBe(404);
    expect(lockedSlug.body).toEqual(unknownSlug.body);
    expect((await agent.get('/api/media/persons/alice?by=path')).status).toBe(200);
    expect(
      (await locked.get('/api/media/media-list?vault=unvaulted')).body.files.map(({ url }) => url),
    ).toEqual([unrelated]);
    expect((await agent.post('/api/media/vault/release').send({ urls: [linked] })).body).toEqual({
      total: 1,
    });
    expect((await locked.get(linked)).status).toBe(200);
    expect((await locked.get(authored)).status).toBe(403);
    expect((await agent.put(putPath).send({ vaulted: false })).body).toEqual({ vaulted: false });
    expect((await locked.get(authored)).status).toBe(200);
    expect((await locked.get('/api/media/persons/p1')).body.vaulted).toBe(false);
    expect((await agent.get('/api/media/vault/items?deleted=true')).body.items).toEqual([]);
  });

  it('hides crops and counts for a person’s individually vaulted file while locked', async () => {
    delete process.env.INDEXER_AUTH_TOKEN;
    delete process.env.ROLLCALL_AUTH_PASSWORD_HASH;
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_VAULT_PASSWORD_HASH = hashPassword('vault secret');
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    const privateUrl = '/media-files/private.jpg';
    const publicUrl = '/media-files/public.jpg';
    const crops = ['p1', 'face_private', 'face_public'];
    const embedding = Array(512).fill(0.01);
    const { set } = require('../lib/sqliteStore');
    set('face-index', {
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexedUrls: [privateUrl, publicUrl],
      faces: [
        { id: 'face_private', personId: 'p1', mediaUrl: privateUrl, embedding },
        { id: 'face_public', personId: 'p1', mediaUrl: publicUrl, embedding },
      ],
      persons: [
        {
          id: 'p1',
          name: 'Alice',
          faceUrl: '/api/media/face/p1.jpg',
          mediaUrls: [privateUrl, publicUrl],
          faceCount: 2,
        },
      ],
    });
    for (const url of [privateUrl, publicUrl]) {
      fs.writeFileSync(path.join(mediaDir, path.basename(url)), `${url} bytes`);
    }
    fs.mkdirSync(path.join(dataDir, '.rollcall'));
    for (const crop of crops) {
      fs.writeFileSync(path.join(dataDir, '.rollcall', `${crop}.jpg`), 'crop bytes');
    }
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();
    const locked = request(app);
    const agent = request.agent(app);
    await agent.post('/api/vault/unlock').send({ password: 'vault secret' });
    expect((await agent.post('/api/media/vault/adopt').send({ urls: [privateUrl] })).status).toBe(
      201,
    );

    const statuses = async (client) =>
      Promise.all(
        crops.map(async (crop) => (await client.get(`/api/media/face/${crop}.jpg`)).status),
      );
    expect(await statuses(locked)).toEqual([403, 403, 200]);
    expect(await statuses(agent)).toEqual([200, 200, 200]);
    const lockedPerson = (await locked.get('/api/media/persons/p1')).body;
    expect(lockedPerson).toMatchObject({ count: 1, faceUrl: null, total: 1 });
    expect(lockedPerson.faces.map(({ id }) => id)).toEqual(['face_public']);
    expect((await agent.get('/api/media/persons/p1')).body).toMatchObject({ count: 2, total: 2 });
  });

  // A person made only of individually vaulted files used to stay listed
  // while locked, with a cover the crop route then refused (blank Review
  // cards). And one vaulted file used to block a cover that came from a
  // public file. The cover's source is found by content, because
  // copyBestCrop() doesn't always pick the best-quality face (a handle's
  // cover comes from its largest sub-cluster).
  it('hides only-vaulted people while locked and gates covers by the cover face’s own file', async () => {
    delete process.env.INDEXER_AUTH_TOKEN;
    delete process.env.ROLLCALL_AUTH_PASSWORD_HASH;
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_VAULT_PASSWORD_HASH = hashPassword('vault secret');
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    const privateUrl = '/media-files/private.jpg';
    const publicUrl = '/media-files/public.jpg';
    const embedding = Array(512).fill(0.01);
    const centroid = Array(512).fill(0.01);
    const face = (id, personId, mediaUrl, qualityScore) => ({
      id,
      personId,
      mediaUrl,
      qualityScore,
      embedding,
      cropUrl: `/api/media/face/${id}.jpg`,
    });
    const person = (id, name, mediaUrls) => ({
      id,
      name,
      nameSource: 'default',
      faceUrl: `/api/media/face/${id}.jpg`,
      mediaUrls,
      faceCount: mediaUrls.length,
      centroid,
    });
    const { set } = require('../lib/sqliteStore');
    set('face-index', {
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexedUrls: [privateUrl, publicUrl],
      faces: [
        face('face_hidden', 'pHidden', privateUrl, 0.9),
        face('face_mixed_private', 'pMixed', privateUrl, 0.2),
        face('face_mixed_public', 'pMixed', publicUrl, 0.9),
        face('face_cover_private', 'pVaultCover', privateUrl, 0.1),
        face('face_cover_public', 'pVaultCover', publicUrl, 0.9),
      ],
      persons: [
        person('pHidden', 'Person 1', [privateUrl]),
        person('pMixed', 'Person 2', [privateUrl, publicUrl]),
        person('pVaultCover', 'Person 3', [privateUrl, publicUrl]),
      ],
    });
    for (const url of [privateUrl, publicUrl]) {
      fs.writeFileSync(path.join(mediaDir, path.basename(url)), `${url} bytes`);
    }
    const cropsDir = path.join(dataDir, '.rollcall');
    fs.mkdirSync(cropsDir);
    for (const [cover, source] of [
      ['pHidden', 'face_hidden'],
      ['pMixed', 'face_mixed_public'],
      ['pVaultCover', 'face_cover_private'],
    ]) {
      fs.writeFileSync(path.join(cropsDir, `${source}.jpg`), `${source} crop`);
      fs.copyFileSync(path.join(cropsDir, `${source}.jpg`), path.join(cropsDir, `${cover}.jpg`));
    }
    for (const crop of ['face_mixed_private', 'face_cover_public']) {
      fs.writeFileSync(path.join(cropsDir, `${crop}.jpg`), `${crop} crop`);
    }
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();
    const locked = request(app);
    const agent = request.agent(app);
    await agent.post('/api/vault/unlock').send({ password: 'vault secret' });
    expect((await agent.post('/api/media/vault/adopt').send({ urls: [privateUrl] })).status).toBe(
      201,
    );

    const ids = (body) => body.persons.map(({ id }) => id);
    const unknown = '/api/media/persons?unidentified=true&qualityReview=unreviewed&sort=count';
    expect(ids((await locked.get(unknown)).body)).toEqual(['pMixed', 'pVaultCover']);
    expect((await locked.get(unknown)).body.total).toBe(2);
    expect(ids((await locked.get('/api/media/persons-names')).body)).toEqual([
      'pMixed',
      'pVaultCover',
    ]);
    expect(ids((await agent.get(unknown)).body)).toEqual(['pMixed', 'pVaultCover', 'pHidden']);

    const pairs = async (client) =>
      (await client.get('/api/media/duplicate-persons')).body.suggestions
        .map(({ personA, personB }) => [personA.id, personB.id].sort().join(':'))
        .sort();
    expect(await pairs(locked)).toEqual(['pMixed:pVaultCover']);
    expect(await pairs(agent)).toHaveLength(3);

    // The sidebar aggregate is shared, so it never counts Vault-only people.
    expect((await locked.get('/api/sidebar-counts')).body).toMatchObject({ unknown: 2, review: 3 });

    const covers = async (client) =>
      Promise.all(
        ['pHidden', 'pMixed', 'pVaultCover'].map(
          async (id) => (await client.get(`/api/media/face/${id}.jpg`)).status,
        ),
      );
    expect(await covers(locked)).toEqual([403, 200, 403]);
    expect(await covers(agent)).toEqual([200, 200, 200]);

    const lockedFaceUrl = async (id) => (await locked.get(`/api/media/persons/${id}`)).body.faceUrl;
    expect(await lockedFaceUrl('pMixed')).toBe('/api/media/face/pMixed.jpg');
    expect(await lockedFaceUrl('pVaultCover')).toBeNull();
    const lockedPeople = (await locked.get(unknown)).body.persons;
    expect(lockedPeople.map(({ faceUrl }) => faceUrl)).toEqual([
      '/api/media/face/pMixed.jpg',
      null,
    ]);
    const pickerCovers = (await locked.get('/api/media/persons-names')).body.persons;
    expect(pickerCovers.map(({ faceUrl }) => faceUrl)).toEqual([
      '/api/media/face/pMixed.jpg',
      null,
    ]);

    // Merge suggestions follow the same rules: no Vault-only people while
    // locked, and no cover whose source face is in the Vault.
    const suggestions = async (client, id) =>
      client.get(`/api/media/persons/${id}/merge-suggestions`);
    const lockedSuggestions = (await suggestions(locked, 'pMixed')).body.suggestions;
    expect(lockedSuggestions).toEqual([
      { id: 'pVaultCover', name: 'Person 3', faceUrl: null, count: 2, confidence: 1 },
    ]);
    expect((await suggestions(locked, 'pHidden')).status).toBe(404);
    expect((await suggestions(locked, 'nobody')).status).toBe(404);
    expect((await suggestions(agent, 'pMixed')).body.suggestions.map(({ id }) => id)).toEqual([
      'pHidden',
      'pVaultCover',
    ]);

    // Compared faces too: none from Vault files, and nobody hidden, while locked.
    const compare = (client, a, b) => client.get(`/api/media/persons/${a}/compare/${b}`);
    const lockedCompare = await compare(locked, 'pMixed', 'pVaultCover');
    expect(lockedCompare.body.alike.map(({ a, b }) => [a.id, b.id])).toEqual([
      ['face_mixed_public', 'face_cover_public'],
    ]);
    expect(lockedCompare.body.a.compared).toBe(1);
    expect(JSON.stringify(lockedCompare.body)).not.toContain('private');
    expect((await compare(agent, 'pMixed', 'pVaultCover')).body.a.compared).toBe(2);
    expect((await compare(locked, 'pMixed', 'pHidden')).status).toBe(404);
    expect((await compare(locked, 'pHidden', 'pMixed')).status).toBe(404);
    expect((await compare(agent, 'pHidden', 'pMixed')).status).toBe(200);
    expect((await compare(agent, 'pMixed', 'pMixed')).status).toBe(400);

    // Mixed groups: a stranger seen only in Vault files is not counted while locked.
    const store = require('../lib/sqliteStore');
    const { faceVector } = require('./helpers/faceVector');
    const strangers = ['one', 'two', 'three'].map((name, i) => ({
      ...store.readFaceIndexEntity('faces', 'face_mixed_private'),
      id: `face_private_${name}`,
      cropUrl: `/api/media/face/face_private_${name}.jpg`,
      embedding: faceVector(200 + 10 * i),
    }));
    const before = store.readFaceIndex(['faces']).faces;
    store.patchFaceIndex({ faces: [...before, ...strangers] });
    const mixed = (client, review = 'unreviewed') =>
      client.get(`/api/media/mixed-groups?qualityReview=${review}`);
    expect((await mixed(locked)).body).toEqual({ groups: [], total: 0, offset: 0, limit: 60 });
    expect((await mixed(agent)).body.groups).toEqual([
      expect.objectContaining({
        person: expect.objectContaining({ id: 'pMixed', qualityReviewedAt: null }),
        faces: 5,
        outside: 3,
      }),
    ]);
    expect((await mixed(agent, 'reviewed')).body.total).toBe(0);
    expect((await mixed(agent, 'other')).status).toBe(400);

    const review = await agent
      .post('/api/media/persons/pMixed/quality-review')
      .send({ reviewed: true });
    expect(review.status).toBe(200);
    expect((await mixed(agent)).body.total).toBe(0);
    expect((await mixed(agent, 'reviewed')).body.total).toBe(1);
    expect((await mixed(agent, 'all')).body.total).toBe(1);
    // Seen together: only in visible files, and only with visible people.
    const seenWith = (client, id) => client.get(`/api/media/persons/${id}/seen-with`);
    const lockedTogether = (await seenWith(locked, 'pMixed')).body;
    expect(lockedTogether).toEqual({
      total: 1,
      people: [
        {
          id: 'pVaultCover',
          name: 'Person 3',
          faceUrl: null,
          count: 1,
          files: [expect.objectContaining({ url: publicUrl, type: 'image' })],
        },
      ],
    });
    const together = (await seenWith(agent, 'pMixed')).body.people;
    expect(together.map(({ id, count }) => [id, count])).toEqual([
      ['pVaultCover', 2],
      ['pHidden', 1],
    ]);
    expect(together[1].files[0].vaultId).toBeTruthy();
    expect((await seenWith(locked, 'pHidden')).status).toBe(403);
    expect((await seenWith(locked, 'nobody')).status).toBe(404);

    // Splitting: a Vault look is neither suggested nor movable while locked.
    const twins = ['twin1', 'twin2'].map((id) => ({
      ...strangers[0],
      id: `face_private_${id}`,
      cropUrl: `/api/media/face/face_private_${id}.jpg`,
    }));
    store.patchFaceIndex({ faces: [...before, ...twins] });
    const split = (client, id, body) => client.post(`/api/media/persons/${id}`).send(body);
    const looks = (client, id) => client.get(`/api/media/persons/${id}/split-suggestions`);
    const faceIds = twins.map(({ id }) => id);
    const lockedLooks = await looks(locked, 'pMixed');
    expect(lockedLooks.body).toMatchObject({ faces: 1, looks: [] });
    expect(JSON.stringify(lockedLooks.body)).not.toContain('private');
    expect((await looks(locked, 'pHidden')).status).toBe(403);
    expect((await split(locked, 'pMixed/split', { faceIds })).status).toBe(409);
    expect((await split(locked, 'pMixed/keep-faces', { faceIds })).status).toBe(409);
    expect((await split(locked, 'pHidden/split', { faceIds })).status).toBe(403);
    const target = { faceIds: ['face_mixed_public'], personId: 'pHidden' };
    expect((await split(locked, 'pMixed/split', target)).status).toBe(403);
    const unlockedLooks = (await looks(agent, 'pMixed')).body;
    expect(unlockedLooks.looks[0].faces.map(({ id }) => id)).toEqual(faceIds);
    // Both faces are in one file, which a delete would move to the Vault trash.
    expect(unlockedLooks.media).toEqual([
      expect.objectContaining({ url: twins[0].mediaUrl, vaultId: expect.any(String) }),
    ]);
    expect(lockedLooks.body).not.toHaveProperty('media');
    const moved = await split(agent, 'pMixed/split', { faceIds });
    expect(moved.body).toMatchObject({ moved: 2, person: { name: 'Person 4' } });
    // Made from Vault files only, so the new person is hidden with them.
    expect(ids((await locked.get(unknown)).body)).not.toContain(moved.body.person.id);
    expect(ids((await agent.get(unknown)).body)).toContain(moved.body.person.id);
    store.patchFaceIndex({ faces: before });

    // A cover matching none of the person's crops can't be traced, so it stays hidden.
    fs.writeFileSync(path.join(cropsDir, 'pMixed.jpg'), 'stale cover');
    expect((await locked.get('/api/media/face/pMixed.jpg')).status).toBe(403);
  });

  it('/health reports sidecar+mediaDir status when ROLLCALL_MEDIA_DIR is set, and 503s when the sidecar is down', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: false, error: 'sidecar unreachable' }),
    }));
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const res = await request(app).get('/health');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      ok: false,
      checks: {
        server: true,
        mediaDir: true,
        storage: true,
        sidecar: false,
        sidecarError: 'sidecar unreachable',
      },
    });
  });

  it('/health returns 200 when the sidecar is reachable', async () => {
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
    }));
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      checks: { server: true, mediaDir: true, storage: true, sidecar: true },
    });
  });

  it('/api/media/media-list 500s (not a silent empty list) when the dir is unreadable', async () => {
    process.env.ROLLCALL_MEDIA_DIR = path.join(mediaDir, 'does-not-exist');
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const request = require('./helpers/nativeFetchRequest');
    const { createApp } = require('../server');
    const app = createApp();

    const res = await request(app).get('/api/media/media-list');

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Cannot read media directory/);
  });

  describe('indexing queue for /tiktok/download', () => {
    beforeEach(() => {
      jest.mock('../lib/faceIndexer', () => ({
        FACES_DIR: '/tmp/faces',
        buildIndex: jest.fn().mockResolvedValue({
          ok: true,
          indexed: 1,
          skipped: [],
          retryable: false,
        }),
        getStatus: jest.fn().mockReturnValue({ running: false }),
        getPersons: jest.fn(() => []),
        getFaceCoverage: jest.fn(() => ({ indexed: [], detected: [] })),
        getDuplicatePersonSuggestions: jest.fn(() => ({ suggestions: [], capped: false })),
        renamePerson: jest.fn(),
        mergePerson: jest.fn(),
        deletePerson: jest.fn(),
        getPersonWithFaces: jest.fn(() => null),
        rejectFace: jest.fn(),
        reassignFace: jest.fn(),
        unpinFace: jest.fn(),
        setFaceCover: jest.fn(),
        deleteMediaFile: jest.fn(),
        linkPersonJid: jest.fn(),
        getFavorites: jest.fn(() => []),
        toggleFavorite: jest.fn((_url) => true),
        isFavorite: jest.fn(() => false),
        getFavoriteMedia: jest.fn(() => []),
      }));
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('indexes a download immediately when nothing else is running', async () => {
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      process.env.ROLLCALL_DATA_DIR = dataDir;
      const request = require('./helpers/nativeFetchRequest');
      const tiktokDownload = require('../lib/tiktokDownload');
      const faceIndexer = require('../lib/faceIndexer');
      const { createApp } = require('../server');

      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
      });

      const app = createApp();
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/x' });
      await advanceTimersByTimeAsync(0);

      expect(faceIndexer.buildIndex).toHaveBeenCalledWith([
        { url: '/media-files/tiktok-1.mp4', type: 'video' },
      ]);
    });

    it('queues a download instead of dropping it when a scan is already running', async () => {
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      process.env.ROLLCALL_DATA_DIR = dataDir;
      const request = require('./helpers/nativeFetchRequest');
      const tiktokDownload = require('../lib/tiktokDownload');
      const faceIndexer = require('../lib/faceIndexer');
      const { createApp } = require('../server');

      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
      });
      // Simulate an in-progress "Scan & index" run for the first poll,
      // then report it as finished.
      faceIndexer.getStatus
        .mockReturnValueOnce({ running: true })
        .mockReturnValue({ running: false });

      const app = createApp();
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/x' });

      // Queue is polling faceIndexer.getStatus() on a 1s timer while it
      // reports running — nothing should be indexed yet.
      expect(faceIndexer.buildIndex).not.toHaveBeenCalled();

      await advanceTimersByTimeAsync(1000);

      expect(faceIndexer.buildIndex).toHaveBeenCalledWith([
        { url: '/media-files/tiktok-1.mp4', type: 'video' },
      ]);
    });

    it('retries a batch that failed (buildIndex resolved with a retryable outcome), then succeeds', async () => {
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      process.env.ROLLCALL_DATA_DIR = dataDir;
      const request = require('./helpers/nativeFetchRequest');
      const tiktokDownload = require('../lib/tiktokDownload');
      const faceIndexer = require('../lib/faceIndexer');
      const { createApp } = require('../server');

      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
      });
      // First attempt fails outright (sidecar down); second succeeds.
      faceIndexer.buildIndex
        .mockResolvedValueOnce({
          ok: false,
          error: 'Sidecar unreachable',
          retryable: true,
        })
        .mockResolvedValue({
          ok: true,
          indexed: 1,
          skipped: [],
          retryable: false,
        });

      const app = createApp();
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/x' });
      await advanceTimersByTimeAsync(0);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(1);

      await advanceTimersByTimeAsync(5000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(2);
    });

    // RC-69: the sidecar host is a laptop that sleeps for hours, far longer
    // than the 3 quick attempts. A batch that is still failing afterwards
    // used to be dropped, leaving those downloads unindexed until someone
    // ran a full "Scan & index" by hand.
    it('defers a batch that is still failing after MAX_INDEX_BATCH_RETRIES and retries it later', async () => {
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      process.env.ROLLCALL_DATA_DIR = dataDir;
      const request = require('./helpers/nativeFetchRequest');
      const tiktokDownload = require('../lib/tiktokDownload');
      const faceIndexer = require('../lib/faceIndexer');
      const { createApp } = require('../server');

      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
      });
      const unreachable = { ok: false, error: 'Sidecar unreachable', retryable: true };
      faceIndexer.buildIndex
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValue({ ok: true, indexed: 1, skipped: [], retryable: false });

      const app = createApp();
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/x' });
      await advanceTimersByTimeAsync(0);
      await advanceTimersByTimeAsync(5000);
      await advanceTimersByTimeAsync(5000);

      // 3 quick attempts (MAX_INDEX_BATCH_RETRIES), then a pause rather
      // than hammering a sidecar that is down.
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(3);
      await advanceTimersByTimeAsync(30000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(3);

      // The deferred batch comes back intact once the first backoff ends.
      await advanceTimersByTimeAsync(30000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(4);
      expect(faceIndexer.buildIndex).toHaveBeenLastCalledWith([
        { url: '/media-files/tiktok-1.mp4', type: 'video' },
      ]);

      // Indexed now, so nothing is left to retry.
      await advanceTimersByTimeAsync(60 * 60_000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(4);
    });

    it('backs off longer each time a deferred batch fails again', async () => {
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      process.env.ROLLCALL_DATA_DIR = dataDir;
      const request = require('./helpers/nativeFetchRequest');
      const tiktokDownload = require('../lib/tiktokDownload');
      const faceIndexer = require('../lib/faceIndexer');
      const { createApp } = require('../server');

      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
      });
      faceIndexer.buildIndex.mockResolvedValue({
        ok: false,
        error: 'Sidecar unreachable',
        retryable: true,
      });

      const app = createApp();
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/x' });
      await advanceInSteps(10_000); // attempts at 0s, 5s, 10s
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(3);

      await advanceInSteps(70_000); // deferred 60s: attempts at 70s, 75s, 80s
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(6);

      // Next pause is 120s, so nothing more until 200s.
      await advanceInSteps(119_000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(6);
      await advanceTimersByTimeAsync(1_000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(7);
    });

    it('defers each failed file only once when several batches fail', async () => {
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      process.env.ROLLCALL_DATA_DIR = dataDir;
      const request = require('./helpers/nativeFetchRequest');
      const tiktokDownload = require('../lib/tiktokDownload');
      const faceIndexer = require('../lib/faceIndexer');
      const { createApp } = require('../server');

      tiktokDownload.downloadMedia
        .mockResolvedValueOnce({ ok: true, files: [{ url: '/media-files/a.mp4', type: 'video' }] })
        .mockResolvedValueOnce({
          ok: true,
          files: [
            { url: '/media-files/a.mp4', type: 'video' },
            { url: '/media-files/b.mp4', type: 'video' },
          ],
        });
      const unreachable = { ok: false, error: 'Sidecar unreachable', retryable: true };
      faceIndexer.buildIndex
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValue({ ok: true, indexed: 2, skipped: [], retryable: false });

      const app = createApp();
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/1' });
      await advanceInSteps(10_000);
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/2' });
      await advanceInSteps(10_000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(6);

      // One shared retry (still on the first 60s timer) carries both files,
      // with a.mp4 only once.
      await advanceInSteps(60_000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(7);
      expect(faceIndexer.buildIndex).toHaveBeenLastCalledWith([
        { url: '/media-files/a.mp4', type: 'video' },
        { url: '/media-files/b.mp4', type: 'video' },
      ]);
    });

    // buildIndex() sets status.error for a file it permanently wrote off
    // (a corrupt image), even though the run itself succeeded. Retrying
    // that batch can only ever produce the same result — the file is
    // already recorded as processed and won't even be re-attempted.
    it('does not retry a run that merely skipped a permanently-broken file', async () => {
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      process.env.ROLLCALL_DATA_DIR = dataDir;
      const request = require('./helpers/nativeFetchRequest');
      const tiktokDownload = require('../lib/tiktokDownload');
      const faceIndexer = require('../lib/faceIndexer');
      const { createApp } = require('../server');

      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
      });
      faceIndexer.buildIndex.mockResolvedValue({
        ok: true,
        indexed: 1,
        skipped: [
          {
            url: '/media-files/tiktok-1.mp4',
            reason: 'image_decode_failed',
            transient: false,
          },
        ],
        retryable: false,
      });
      faceIndexer.getStatus.mockReturnValue({
        running: false,
        error: 'Skipped /media-files/tiktok-1.mp4: image_decode_failed',
      });

      const app = createApp();
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/x' });
      await advanceTimersByTimeAsync(0);

      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(1);
      await advanceTimersByTimeAsync(30000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(1);
    });

    // A "Scan & index" click landing between the drain loop's running
    // check and its buildIndex() call makes that call a no-op. Burning a
    // retry attempt on it would let three such collisions discard the
    // batch entirely — exactly what queueing was meant to prevent.
    describe('scheduled integrity checks', () => {
      let integrity;
      beforeEach(() => {
        process.env.ROLLCALL_MEDIA_DIR = mediaDir;
        process.env.ROLLCALL_DATA_DIR = dataDir;
        process.env.ROLLCALL_OCR_SEARCH = 'false';
        integrity = { tick: jest.fn(), status: jest.fn() };
        jest.doMock('../lib/mediaIntegrity', () => ({ createIntegrity: () => integrity }));
      });
      afterEach(() => {
        delete process.env.ROLLCALL_OCR_SEARCH;
        delete process.env.ROLLCALL_CLIP_SEARCH;
      });
      const lastBusy = () => integrity.tick.mock.calls.at(-1)[1];
      // Lets a finished round or batch unwind before the next tick.
      const settle = async () => {
        for (let i = 0; i < 10; i++) await Promise.resolve();
      };

      it('ticks every minute and skips while face indexing or the index queue is busy', async () => {
        process.env.ROLLCALL_CLIP_SEARCH = 'false';
        const request = require('./helpers/nativeFetchRequest');
        const tiktokDownload = require('../lib/tiktokDownload');
        const faceIndexer = require('../lib/faceIndexer');
        const { createApp, startBackgroundIndexing } = require('../server');
        startBackgroundIndexing();
        expect(integrity.tick).not.toHaveBeenCalled();
        await advanceTimersByTimeAsync(60_000);
        expect(integrity.tick).toHaveBeenCalledTimes(1);
        expect(integrity.tick).toHaveBeenLastCalledWith(expect.any(Number), false);

        faceIndexer.getStatus.mockReturnValue({ running: true });
        await advanceTimersByTimeAsync(60_000);
        expect(lastBusy()).toBe(true);

        // The queue drains while buildIndex is still working on a download.
        faceIndexer.getStatus.mockReturnValue({ running: false });
        let finish;
        faceIndexer.buildIndex.mockImplementation(
          () => new Promise((resolve) => (finish = resolve)),
        );
        tiktokDownload.downloadMedia.mockResolvedValue({
          ok: true,
          files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
        });
        await request(createApp())
          .post('/tiktok/download')
          .send({ url: 'https://vt.tiktok.com/x' });
        await advanceTimersByTimeAsync(60_000);
        expect(lastBusy()).toBe(true);
        finish({ ok: true, indexed: 1, skipped: [], retryable: false });
        await settle();
        await advanceTimersByTimeAsync(60_000);
        expect(lastBusy()).toBe(false);
      });

      it('cleans up the Vault trash only when that is switched on', async () => {
        process.env.ROLLCALL_CLIP_SEARCH = 'false';
        const tick = jest.fn();
        const createVaultTrashCleanup = jest.fn(() => ({ tick }));
        jest.doMock('../lib/vaultTrashCleanup', () => ({ createVaultTrashCleanup }));
        const config = require('../lib/config');
        const { startBackgroundIndexing } = require('../server');
        const on = config.VAULT_TRASH_CLEANUP;
        try {
          startBackgroundIndexing();
          await advanceTimersByTimeAsync(2 * 60 * 60_000);
          expect(createVaultTrashCleanup).not.toHaveBeenCalled();

          config.VAULT_TRASH_CLEANUP = true;
          startBackgroundIndexing();
          expect(createVaultTrashCleanup).toHaveBeenCalledWith({
            keepDays: config.VAULT_TRASH_DAYS,
            alert: null,
          });
          await advanceTimersByTimeAsync(60_000);
          expect(tick).toHaveBeenCalledTimes(1);
          await advanceTimersByTimeAsync(3 * 60 * 60_000);
          expect(tick).toHaveBeenCalledTimes(4);
        } finally {
          config.VAULT_TRASH_CLEANUP = on;
        }
      });

      it('saves photos from trashed videos only with a number of photos set', async () => {
        process.env.ROLLCALL_CLIP_SEARCH = 'false';
        const trashPhotos = { tick: jest.fn(), attach: jest.fn(), next: jest.fn(), run: jest.fn() };
        const createTrashPhotos = jest.fn(() => trashPhotos);
        jest.doMock('../lib/trashPhotos', () => ({ createTrashPhotos }));
        const config = require('../lib/config');
        const before = config.VAULT_TRASH_PHOTOS;
        const warn = jest.spyOn(require('../lib/logger'), 'warn').mockImplementation(() => {});
        const warned = () =>
          warn.mock.calls.some(([line]) => line.startsWith('ROLLCALL_VAULT_TRASH_PHOTOS is not'));
        const start = async (photos) => {
          config.VAULT_TRASH_PHOTOS = photos;
          delete require.cache[require.resolve('../server')];
          const server = require('../server');
          server.startBackgroundIndexing();
          await advanceTimersByTimeAsync(60_000);
          return server.faceRouteOptions().trashPhotos;
        };
        try {
          expect(await start(0)).toBe(null);
          expect(warned()).toBe(false);
          expect(await start(null)).toBe(null);
          expect(warned()).toBe(true);
          expect(createTrashPhotos).not.toHaveBeenCalled();

          // The cleanup is off here: the photos do not depend on it.
          expect(config.VAULT_TRASH_CLEANUP).toBe(false);
          expect(await start(4)).toBe(trashPhotos);
          expect(createTrashPhotos.mock.calls[0][0]).toMatchObject({
            count: 4,
            keepDays: config.VAULT_TRASH_DAYS,
            mediaDir,
            alert: null,
          });
          expect(trashPhotos.tick).toHaveBeenCalledTimes(1);
          await advanceTimersByTimeAsync(2 * 60 * 60_000);
          expect(trashPhotos.tick).toHaveBeenCalledTimes(3);
        } finally {
          config.VAULT_TRASH_PHOTOS = before;
          warn.mockRestore();
        }
      });

      it('cleans up old recordings only with both marks and what it needs switched on', async () => {
        process.env.ROLLCALL_CLIP_SEARCH = 'false';
        const trashPhotos = { tick: jest.fn(), attach: jest.fn(), next: jest.fn(), run: jest.fn() };
        jest.doMock('../lib/trashPhotos', () => ({ createTrashPhotos: () => trashPhotos }));
        jest.doMock('../lib/vaultTrashCleanup', () => ({
          createVaultTrashCleanup: () => ({ tick: jest.fn() }),
        }));
        const tick = jest.fn();
        const createRecordingCleanup = jest.fn(() => ({ tick }));
        const actual = jest.requireActual('../lib/recordingCleanup');
        const startAgeLimit = jest.fn((seconds) => (seconds ? { seconds, since: 1 } : null));
        jest.doMock('../lib/recordingCleanup', () => ({
          ...actual,
          startAgeLimit,
          createRecordingCleanup,
        }));
        const copies = jest.fn(() => ({ tick: jest.fn() }));
        jest.doMock('../lib/recordingCopies', () => ({ createRecordingCopies: copies }));
        const notice = jest.fn(() => ({ tick: jest.fn() }));
        jest.doMock('../lib/recordingNotice', () => ({ createRecordingNotice: notice }));
        const config = require('../lib/config');
        const faceIndexer = require('../lib/faceIndexer');
        const before = { ...config };
        const warn = jest.spyOn(require('../lib/logger'), 'warn').mockImplementation(() => {});
        const warned = () =>
          warn.mock.calls.filter(([line]) => line.startsWith('Old recordings are not')).length;
        const start = async ({
          marks = ['100', '90'],
          cleanup = true,
          photos = 6,
          hours = '',
          chat = '',
        } = {}) => {
          process.env.ROLLCALL_VAULT_RECORDINGS_HOURS = hours;
          process.env.ROLLCALL_VAULT_RECORDINGS_TELEGRAM = chat;
          [
            process.env.ROLLCALL_VAULT_RECORDINGS_START_GB,
            process.env.ROLLCALL_VAULT_RECORDINGS_STOP_GB,
          ] = marks;
          Object.assign(config, { VAULT_TRASH_CLEANUP: cleanup, VAULT_TRASH_PHOTOS: photos });
          delete require.cache[require.resolve('../server')];
          const server = require('../server');
          server.startBackgroundIndexing();
          await advanceTimersByTimeAsync(60_000);
          return server;
        };
        try {
          await start({ marks: ['', ''] });
          expect(warned()).toBe(0);
          await start({ marks: ['90', '100'] });
          await start({ cleanup: false });
          await start({ photos: 0 });
          expect(warned()).toBe(3);
          expect(createRecordingCleanup).not.toHaveBeenCalled();

          const server = await start();
          expect(tick).toHaveBeenCalledTimes(1);
          await advanceTimersByTimeAsync(20 * 60_000);
          expect(tick).toHaveBeenCalledTimes(3);
          const [{ isBusy, ...options }] = createRecordingCleanup.mock.calls[0];
          expect(options).toMatchObject({
            marks: { startBytes: 100 * 1024 ** 3, stopBytes: 90 * 1024 ** 3 },
            mediaDir,
            photos: trashPhotos,
            alert: null,
            ageLimit: null,
            needsCopy: false,
          });
          expect(notice).not.toHaveBeenCalled();
          expect(copies.mock.calls.at(-1)[0]).toMatchObject({ chat: null });

          await start({ marks: ['', ''], hours: '48' });
          expect(createRecordingCleanup).toHaveBeenCalledTimes(2);
          expect(createRecordingCleanup.mock.calls[1][0]).toMatchObject({
            marks: null,
            ageLimit: { seconds: 48 * 60 * 60, since: 1 },
          });
          expect(notice).toHaveBeenCalledTimes(1);
          // Someone counts on copies that cannot be sent, so nothing is removed at all.
          await start({ hours: '48', chat: 'me' });
          await start({ hours: '48', chat: 'HP' });
          expect(createRecordingCleanup).toHaveBeenCalledTimes(2);
          expect(notice).toHaveBeenCalledTimes(1);
          expect(
            warn.mock.calls.filter(([line]) => line.startsWith('Recordings are neither copied')),
          ).toHaveLength(2);
          integrity.status = jest.fn(() => ({ running: false }));
          expect(isBusy()).toBe(false);
          integrity.status.mockReturnValue({ running: true });
          expect(isBusy()).toBe(true);
          integrity.status.mockReturnValue({ running: false });
          faceIndexer.getStatus.mockReturnValue({ running: true });
          expect(isBusy()).toBe(true);
          faceIndexer.getStatus.mockReturnValue({ running: false });
          let finish;
          const job = server
            .faceRouteOptions()
            .trackJob(() => new Promise((resolve) => (finish = resolve)))();
          expect(isBusy()).toBe(true);
          finish();
          await job;
          expect(isBusy()).toBe(false);
        } finally {
          Object.assign(config, before);
          delete process.env.ROLLCALL_VAULT_RECORDINGS_START_GB;
          delete process.env.ROLLCALL_VAULT_RECORDINGS_STOP_GB;
          delete process.env.ROLLCALL_VAULT_RECORDINGS_HOURS;
          delete process.env.ROLLCALL_VAULT_RECORDINGS_TELEGRAM;
          warn.mockRestore();
        }
      });

      describe('scene pictures', () => {
        let sceneIndex;
        beforeEach(() => {
          const actual = jest.requireActual('../lib/sceneIndex');
          sceneIndex = {
            hasRows: jest.fn(() => false),
            withScenes: jest.fn(async (query, scored) => scored),
            prune: jest.fn(() => 0),
            backfill: jest.fn(async () => ({ processed: 0, failed: 0, stoppedEarly: false })),
            status: jest.fn(() => ({ checked: 0, total: 0, pictures: 0 })),
          };
          jest.doMock('../lib/sceneIndex', () => ({
            ...actual,
            createSceneIndex: () => sceneIndex,
          }));
          process.env.ROLLCALL_CLIP_SEARCH = 'false';
        });
        afterEach(() => {
          delete process.env.ROLLCALL_SCENE_SEARCH;
          delete process.env.ROLLCALL_SCENE_HOURS_UTC;
        });
        const roundOptions = () => sceneIndex.backfill.mock.calls.at(-1)[1];

        it.each([undefined, 'off', 'typo'])(
          'with %p only rows of deleted files are cleaned up',
          async (mode) => {
            if (mode) process.env.ROLLCALL_SCENE_SEARCH = mode;
            const logger = require('../lib/logger');
            const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
            const { startBackgroundIndexing } = require('../server');
            startBackgroundIndexing();
            await advanceTimersByTimeAsync(60_000);
            expect(sceneIndex.prune).not.toHaveBeenCalled();
            expect(sceneIndex.backfill).not.toHaveBeenCalled();
            expect(warn.mock.calls.some(([line]) => line.includes('ROLLCALL_SCENE_SEARCH'))).toBe(
              mode === 'typo',
            );

            sceneIndex.hasRows.mockReturnValue(true);
            startBackgroundIndexing();
            await advanceTimersByTimeAsync(60_000);
            await settle();
            expect(sceneIndex.prune).toHaveBeenCalledTimes(1);
            expect(roundOptions().enabled).toBe(false);
            warn.mockRestore();
          },
        );

        it.each([
          ['off', false],
          ['store', false],
          ['search', true],
        ])('with %s, whether a smart search uses the pictures is %p', async (mode, used) => {
          process.env.ROLLCALL_SCENE_SEARCH = mode;
          // Loaded here, because resetModules() runs the factory again before the next test has
          // set its data directory.
          const actual = jest.requireActual('../lib/faceSidecarClient');
          jest.doMock('../lib/faceSidecarClient', () => ({
            ...actual,
            embedText: async () => ({ ok: true, embedding: new Float32Array(512) }),
          }));
          const { faceRouteOptions, startBackgroundIndexing } = require('../server');
          const { clipSearch } = faceRouteOptions();
          expect((await clipSearch('x', [], { scenes: true })).ok).toBe(true);
          expect(sceneIndex.withScenes).toHaveBeenCalledTimes(used ? 1 : 0);
          // A single search can leave them out.
          expect((await clipSearch('x', [], { scenes: false })).ok).toBe(true);
          expect(sceneIndex.withScenes).toHaveBeenCalledTimes(used ? 1 : 0);

          startBackgroundIndexing();
          // The rows are read at the start, not by the first search.
          expect(sceneIndex.hasRows).toHaveBeenCalledTimes(1);
          await advanceTimersByTimeAsync(60_000);
          await settle();
          expect(sceneIndex.backfill.mock.calls.map(([, { enabled }]) => enabled)).toEqual(
            mode === 'off' ? [] : [true],
          );
        });

        it('store waits for face indexing, photo sets, imports and similar-shots scans', async () => {
          process.env.ROLLCALL_SCENE_SEARCH = 'store';
          const finish = {};
          const job = (name) => jest.fn(() => new Promise((resolve) => (finish[name] = resolve)));
          jest.doMock('../lib/photoSetPicker', () => ({ pickPhotos: job('photos') }));
          jest.doMock('../lib/similarShots', () => ({
            scan: job('scan'),
            loadReport: () => null,
          }));
          fs.writeFileSync(path.join(mediaDir, 'a.jpg'), 'a');
          const request = require('./helpers/nativeFetchRequest');
          const faceIndexer = require('../lib/faceIndexer');
          const { createApp, faceRouteOptions, startBackgroundIndexing } = require('../server');
          startBackgroundIndexing();
          await advanceTimersByTimeAsync(60_000);
          await settle();
          const { enabled, isBusy, isReady } = roundOptions();
          expect(enabled).toBe(true);
          expect(isBusy()).toBe(false);
          // The photo has no vector yet.
          expect(isReady([{ url: '/media-files/a.jpg', type: 'image' }])).toBe(false);
          expect(isReady([])).toBe(true);

          faceIndexer.getStatus.mockReturnValue({ running: true });
          expect(isBusy()).toBe(true);
          faceIndexer.getStatus.mockReturnValue({ running: false });
          expect(isBusy()).toBe(false);

          for (const picker of ['pickPhotos', 'pickImportPhotos']) {
            const photos = faceRouteOptions()[picker]('a.mp4', 'out');
            expect([picker, isBusy()]).toEqual([picker, true]);
            finish.photos({ photos: [] });
            await photos;
            expect([picker, isBusy()]).toEqual([picker, false]);
          }

          const started = await request(createApp()).post('/api/media/similar-shots/scan').send({});
          expect(started.status).toBe(202);
          expect(isBusy()).toBe(true);
          finish.scan({ groups: [] });
          await settle();
          expect(isBusy()).toBe(false);
        });

        it('in the hours set for it, only imports do not hold it up', async () => {
          process.env.ROLLCALL_SCENE_SEARCH = 'store';
          process.env.ROLLCALL_SCENE_HOURS_UTC = '0-24';
          let finish;
          jest.doMock('../lib/photoSetPicker', () => ({
            pickPhotos: () => new Promise((resolve) => (finish = resolve)),
          }));
          const faceIndexer = require('../lib/faceIndexer');
          const { faceRouteOptions, startBackgroundIndexing } = require('../server');
          startBackgroundIndexing();
          await advanceTimersByTimeAsync(60_000);
          await settle();
          const { isBusy } = roundOptions();
          for (const [picker, busy] of [
            ['pickPhotos', true],
            ['pickImportPhotos', false],
          ]) {
            const photos = faceRouteOptions()[picker]('a.mp4', 'out');
            expect([picker, isBusy()]).toEqual([picker, busy]);
            finish({ photos: [] });
            await photos;
          }
          faceIndexer.getStatus.mockReturnValue({ running: true });
          expect(isBusy()).toBe(true);
          faceIndexer.getStatus.mockReturnValue({ running: false });
        });
      });

      it('clears download work dirs a restart left in the media dir', () => {
        process.env.ROLLCALL_CLIP_SEARCH = 'false';
        const tiktokDownload = require('../lib/tiktokDownload');
        const { startBackgroundIndexing } = require('../server');
        startBackgroundIndexing();
        expect(tiktokDownload.removeOrphanWorkDirs).toHaveBeenCalledWith(mediaDir);
      });

      it('skips while a CLIP or OCR backfill round is running', async () => {
        const rounds = [];
        jest.doMock('../lib/clipIndex', () => ({
          createClipIndex: () => ({}),
          runBackfillRound: jest.fn(() => new Promise((resolve) => rounds.push(resolve))),
        }));
        const { startBackgroundIndexing } = require('../server');
        startBackgroundIndexing();
        // The first backfill round starts on the same minute as the first tick.
        await advanceTimersByTimeAsync(60_000);
        await advanceTimersByTimeAsync(60_000);
        expect(lastBusy()).toBe(true);
        // Every round has to end, not just one of them.
        rounds.forEach((finish) => finish({}));
        await settle();
        await advanceTimersByTimeAsync(60_000);
        expect(lastBusy()).toBe(false);
      });
    });

    it('re-queues a batch that raced a scan instead of burning a retry on it', async () => {
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      process.env.ROLLCALL_DATA_DIR = dataDir;
      const request = require('./helpers/nativeFetchRequest');
      const tiktokDownload = require('../lib/tiktokDownload');
      const faceIndexer = require('../lib/faceIndexer');
      const { createApp } = require('../server');

      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
      });
      faceIndexer.buildIndex.mockResolvedValueOnce({ ok: false, busy: true }).mockResolvedValue({
        ok: true,
        indexed: 1,
        skipped: [],
        retryable: false,
      });

      const app = createApp();
      await request(app).post('/tiktok/download').send({ url: 'https://vt.tiktok.com/x' });
      await advanceTimersByTimeAsync(0);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(1);

      // Retried on the 1s busy-wait, not the 5s failure backoff, and
      // with the batch intact.
      await advanceTimersByTimeAsync(1000);
      expect(faceIndexer.buildIndex).toHaveBeenCalledTimes(2);
      expect(faceIndexer.buildIndex).toHaveBeenLastCalledWith([
        { url: '/media-files/tiktok-1.mp4', type: 'video' },
      ]);
    });
  });
});
