'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { MEDIA_EXTS } = require('../lib/mediaScanner');
let scanMediaDir;

describe('mediaScanner.scanMediaDir', () => {
  let dir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-data-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
    ({ scanMediaDir } = require('../lib/mediaScanner'));
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  function touch(name, mtime) {
    const full = path.join(dir, name);
    fs.writeFileSync(full, 'bytes');
    // Explicit, well-separated mtimes — writing files in a tight loop
    // can land within the same filesystem-timestamp granularity,
    // which would make an ordering assertion flaky.
    fs.utimesSync(full, mtime, mtime);
  }

  test('sorts newest-first by mtime, not filename/readdir order', () => {
    const now = Date.now() / 1000;
    // Filenames deliberately out of chronological order, so a pass
    // driven by filename or readdir order (alphabetical on most
    // filesystems) wouldn't produce the same result as mtime order.
    touch('a-oldest.jpg', now - 300);
    touch('c-newest.jpg', now);
    touch('b-middle.jpg', now - 150);

    const results = [];
    scanMediaDir(dir, dir, results);

    expect(results.map((r) => r.url)).toEqual([
      '/media-files/c-newest.jpg',
      '/media-files/b-middle.jpg',
      '/media-files/a-oldest.jpg',
    ]);
  });

  test('records walk and metadata timings only when given a timing object', () => {
    touch('a.jpg', Date.now() / 1000);

    const timing = {};
    const timed = [];
    scanMediaDir(dir, dir, timed, timing);
    expect(timing).toEqual({ walkMs: expect.any(Number), metadataMs: expect.any(Number) });
    expect(timing.walkMs).toBeGreaterThanOrEqual(0);
    expect(timing.metadataMs).toBeGreaterThanOrEqual(0);

    const untimed = [];
    scanMediaDir(dir, dir, untimed);
    expect(untimed).toEqual(timed);
  });

  test('sorts newest-first across subdirectories too', () => {
    fs.mkdirSync(path.join(dir, 'sub'));
    const now = Date.now() / 1000;
    touch('top-old.jpg', now - 100);
    const subFull = path.join(dir, 'sub', 'sub-new.jpg');
    fs.writeFileSync(subFull, 'bytes');
    fs.utimesSync(subFull, now, now);

    const results = [];
    scanMediaDir(dir, dir, results);

    expect(results.map((r) => r.url)).toEqual([
      '/media-files/sub/sub-new.jpg',
      '/media-files/top-old.jpg',
    ]);
  });

  test('returns public media fields and provenance — no leaked internal fields (e.g. mtimeMs)', () => {
    touch('photo.jpg', Date.now() / 1000);
    const results = [];
    scanMediaDir(dir, dir, results);
    expect(results).toEqual([
      {
        url: '/media-files/photo.jpg',
        type: 'image',
        size: 5,
        provenance: expect.objectContaining({ arrivedAt: null, arrivalBasis: 'unknown' }),
      },
    ]);
  });

  test('filters by known extension and skips dot-directories (e.g. .git)', () => {
    touch('video.mp4', Date.now() / 1000);
    touch('notes.txt', Date.now() / 1000);
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'inside.jpg'), 'bytes');

    const results = [];
    scanMediaDir(dir, dir, results);

    expect(results.map((r) => r.url)).toEqual(['/media-files/video.mp4']);
    expect(results[0].type).toBe('video');
  });

  test('MEDIA_EXTS maps every supported extension to image or video', () => {
    for (const kind of MEDIA_EXTS.values()) {
      expect(['image', 'video']).toContain(kind);
    }
  });
});

describe('mediaScanner.scanMediaDir merges in mediaMeta.js metadata', () => {
  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-data-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('a file with stored metadata sorts by createdAt, ahead of a newer-mtime file with none', () => {
    const mediaMeta = require('../lib/mediaMeta');
    const { scanMediaDir } = require('../lib/mediaScanner');

    // old-post.mp4 is downloaded (touched) most recently, but its
    // *actual TikTok post date* (createdAt) is old — it should sort
    // BEHIND fresh-nometa.jpg, which has no metadata at all and falls
    // back to its (more recent) mtime.
    const oldPost = path.join(mediaDir, 'old-post.mp4');
    fs.writeFileSync(oldPost, 'bytes');
    const now = Date.now() / 1000;
    fs.utimesSync(oldPost, now, now); // downloaded "now"
    mediaMeta.setMediaMeta('old-post.mp4', {
      createdAt: now - 100000, // but actually posted long ago
      author: 'Alice',
      authorHandle: '@alice',
      authorAvatarUrl: '/api/media/media-thumbs/a.jpg',
      coverUrl: '/api/media/media-thumbs/a-cover.jpg',
      description: 'a caption',
      stats: { likes: 5, plays: 10, shares: 1, comments: 2, downloads: 0, collects: 0 },
    });

    const freshNoMeta = path.join(mediaDir, 'fresh-nometa.jpg');
    fs.writeFileSync(freshNoMeta, 'bytes');
    fs.utimesSync(freshNoMeta, now - 1, now - 1); // 1s older mtime, no metadata

    const results = [];
    scanMediaDir(mediaDir, mediaDir, results);

    expect(results.map((r) => r.url)).toEqual([
      '/media-files/fresh-nometa.jpg',
      '/media-files/old-post.mp4',
    ]);

    const withMeta = results.find((r) => r.url === '/media-files/old-post.mp4');
    expect(withMeta.createdAt).toBe(now - 100000);
    expect(withMeta.author).toEqual({
      name: 'Alice',
      handle: '@alice',
      avatarUrl: '/api/media/media-thumbs/a.jpg',
    });
    expect(withMeta.coverUrl).toBe('/api/media/media-thumbs/a-cover.jpg');
    expect(withMeta.description).toBe('a caption');
    expect(withMeta.stats).toEqual({
      likes: 5,
      plays: 10,
      shares: 1,
      comments: 2,
      downloads: 0,
      collects: 0,
    });

    const noMeta = results.find((r) => r.url === '/media-files/fresh-nometa.jpg');
    expect(noMeta).toMatchObject({
      url: '/media-files/fresh-nometa.jpg',
      type: 'image',
      provenance: { arrivedAt: null, arrivalBasis: 'unknown' },
    });
  });
});
