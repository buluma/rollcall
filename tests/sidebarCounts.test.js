'use strict';

// Every open tab polls /api/sidebar-counts every 15 s. Counting walks the
// whole media directory, so an idle library must not be recounted each time.

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../lib/tiktokClient', () => ({ resolveVideo: jest.fn() }));
jest.mock('../lib/tiktokProfileScraper', () => ({ getProfileWithPosts: jest.fn() }));
jest.mock('../lib/tiktokDownload', () => ({
  downloadMedia: jest.fn(),
  removeOrphanWorkDirs: jest.fn(() => 0),
}));

const POLL_MS = 16_000;
const MAX_AGE_MS = 5 * 60_000;

describe('GET /api/sidebar-counts', () => {
  let mediaDir;
  let dataDir;
  let origEnv;
  let now;
  let scan;
  let counts;

  beforeEach(async () => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-counts-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-counts-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    // Bun loads a developer's .env, which can set a token.
    delete process.env.INDEXER_AUTH_TOKEN;
    delete process.env.ROLLCALL_AUTH_PASSWORD_HASH;
    jest.resetModules();
    now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    // server.js takes its reference on require, so spy first.
    scan = jest.spyOn(require('../lib/mediaScanner'), 'scanMediaDir');
    const request = require('./helpers/nativeFetchRequest');
    const app = require('../server').createApp();
    counts = async () => {
      const res = await request(app).get('/api/sidebar-counts');
      expect(res.status).toBe(200);
      return res.body;
    };
    // The first scan saves a baseline for existing files, so the next poll
    // counts once more before the library is idle.
    await counts();
    now += POLL_MS;
    await counts();
    scan.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    require('../lib/sqliteStore').close();
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('polling an unchanged library does not scan it again', async () => {
    for (let poll = 0; poll < 5; poll++) {
      now += POLL_MS;
      await counts();
    }
    expect(scan).not.toHaveBeenCalled();
  });

  test('a database change is counted on the next poll', async () => {
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'new');
    require('../lib/mediaMeta').recordImport('new.jpg', { method: 'download' });
    now += POLL_MS;
    expect((await counts()).inbox).toBe(1);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  test('a file added outside Rollcall is counted within five minutes', async () => {
    fs.writeFileSync(path.join(mediaDir, 'copied.jpg'), 'copied');
    now += POLL_MS;
    expect((await counts()).inbox).toBe(0);
    now += MAX_AGE_MS;
    expect((await counts()).inbox).toBe(1);
  });

  test('counts from an incomplete scan are not kept past the next poll', async () => {
    scan.mockImplementationOnce(() => false);
    now += MAX_AGE_MS;
    await counts();
    now += POLL_MS;
    await counts();
    expect(scan).toHaveBeenCalledTimes(2);
  });
});
