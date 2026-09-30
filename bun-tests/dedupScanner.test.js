import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const require = createRequire(import.meta.url);

describe('dedupScanner', () => {
  let mediaDir;
  let dataDir;
  let origEnv;
  let dedupScanner;

  function clearConfigModules() {
    for (const modulePath of ['../lib/dedupScanner', '../lib/sqliteStore', '../lib/config']) {
      delete require.cache[require.resolve(modulePath)];
    }
  }

  beforeEach(async () => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dedup-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dedup-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    clearConfigModules();
    dedupScanner = require('../lib/dedupScanner');

    // dHash compares each pixel to its right neighbor, so a flat solid-color
    // image always hashes to all-zero regardless of hue — these need an
    // actual gradient to produce a distinguishing fingerprint. "a" and "b"
    // are byte-identical left-to-right gradients (a "repost"); "c" is the
    // gradient reversed, which flips most of the hash's bits.
    const size = 64;
    function gradientBuffer(reversed) {
      const buf = Buffer.alloc(size * size * 3);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const v = reversed ? 255 - Math.floor((x / size) * 255) : Math.floor((x / size) * 255);
          const i = (y * size + x) * 3;
          buf[i] = v;
          buf[i + 1] = v;
          buf[i + 2] = v;
        }
      }
      return buf;
    }
    const raw = { raw: { width: size, height: size, channels: 3 } };
    await sharp(gradientBuffer(false), raw).jpeg().toFile(path.join(mediaDir, 'a.jpg'));
    await sharp(gradientBuffer(false), raw).jpeg().toFile(path.join(mediaDir, 'b.jpg'));
    await sharp(gradientBuffer(true), raw).jpeg().toFile(path.join(mediaDir, 'c.jpg'));
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    clearConfigModules();
  });

  test('hammingDistance is 0 for identical hashes and counts differing bits otherwise', () => {
    expect(dedupScanner.hammingDistance('00ff', '00ff')).toBe(0);
    expect(dedupScanner.hammingDistance('0000', '000f')).toBe(4);
    expect(dedupScanner.hammingDistance(null, '0000')).toBe(Infinity);
  });

  test('groups visually-identical images together and leaves a distinct one out', async () => {
    const files = [
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
      { url: '/media-files/c.jpg', type: 'image' },
    ];
    const groups = await dedupScanner.scanAndGroup(mediaDir, files);
    expect(groups.length).toBe(1);
    const urls = groups[0].files.map((f) => f.url).sort();
    expect(urls).toEqual(['/media-files/a.jpg', '/media-files/b.jpg']);
    // a.jpg and b.jpg are byte-identical images, so each one's closest match
    // in the group is 100%, not merely "close enough to pass threshold".
    for (const file of groups[0].files) {
      expect(file.similarity).toBe(100);
    }
  });

  test('groups only files with the same full content hash', () => {
    const files = [
      { url: '/media-files/a.jpg', type: 'image', phash: '0000', sha256: 'same' },
      { url: '/media-files/b.jpg', type: 'image', phash: '0001', sha256: 'same' },
      // It is visually very close to a.jpg/b.jpg but has different content.
      { url: '/media-files/c.jpg', type: 'image', phash: '0000', sha256: 'different' },
    ];

    const forward = dedupScanner._private.groupHashedFiles(files);
    const reversed = dedupScanner._private.groupHashedFiles([...files].reverse());

    expect(forward).toHaveLength(1);
    expect(forward[0].files.map((file) => file.url)).toEqual([
      '/media-files/a.jpg',
      '/media-files/b.jpg',
    ]);
    expect(reversed).toEqual(forward);
    expect(forward[0].files.every((file) => file.matchType === 'exact')).toBe(true);
  });

  test('caches hashes to disk and skips rehashing an unchanged file on a second scan', async () => {
    const files = [
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
    ];
    await dedupScanner.scanAndGroup(mediaDir, files);
    const store = require('../lib/sqliteStore');
    const before = store.read('dedup-hashes');

    const groups = await dedupScanner.scanAndGroup(mediaDir, files);
    const after = store.read('dedup-hashes');

    expect(groups.length).toBe(1);
    expect(after['a.jpg'].mtimeMs).toBe(before['a.jpg'].mtimeMs);
    expect(after['a.jpg'].sha256).toBe(before['a.jpg'].sha256);
    expect(after['a.jpg'].size).toBe(before['a.jpg'].size);
  });

  test('drops cache entries for files no longer present in the scan', async () => {
    await dedupScanner.scanAndGroup(mediaDir, [
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/c.jpg', type: 'image' },
    ]);
    await dedupScanner.scanAndGroup(mediaDir, [{ url: '/media-files/a.jpg', type: 'image' }]);
    const cache = require('../lib/sqliteStore').read('dedup-hashes');
    expect(Object.keys(cache)).toEqual(['a.jpg']);
  });

  test('does not cache a failed hash, so a transient failure is retried next scan', async () => {
    // A file removed after enumeration must not poison the cache.
    const files = [{ url: '/media-files/broken.jpg', type: 'image' }];

    const groups = await dedupScanner.scanAndGroup(mediaDir, files);
    expect(groups).toEqual([]);

    const cache = require('../lib/sqliteStore').read('dedup-hashes');
    expect(cache['broken.jpg']).toBeUndefined();
  });

  test('reports skipped files and scan progress accurately', async () => {
    const progress = [];
    const report = await dedupScanner.scanWithReport(
      mediaDir,
      [
        { url: '/media-files/a.jpg', type: 'image' },
        { url: '/media-files/broken.jpg', type: 'image' },
      ],
      undefined,
      { onProgress: (state) => progress.push(state) },
    );

    expect(report).toMatchObject({ total: 2, hashed: 1, skipped: 1 });
    expect(report.failedUrls).toEqual(['/media-files/broken.jpg']);
    expect(progress.at(-1)).toMatchObject({
      processed: 2,
      total: 2,
      hashed: 1,
      skipped: 1,
      cached: 0,
      newlyHashed: 1,
      failed: 1,
    });
  });

  test('persists a completed report until the media set changes', async () => {
    const files = [
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
    ];
    const report = await dedupScanner.scanWithReport(mediaDir, files);
    dedupScanner.saveScanReport(report);

    expect(dedupScanner.loadScanReport(mediaDir, files)).toMatchObject({
      total: 2,
      hashed: 2,
      skipped: 0,
      groups: report.groups,
    });

    await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .jpeg()
      .toFile(path.join(mediaDir, 'a.jpg'));
    const changedAt = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(mediaDir, 'a.jpg'), changedAt, changedAt);
    expect(dedupScanner.loadScanReport(mediaDir, files)).toBeNull();
  });

  test('compares a new file against cached content and reports recoverable bytes', async () => {
    const first = [{ url: '/media-files/a.jpg', type: 'image' }];
    await dedupScanner.scanWithReport(mediaDir, first);
    const report = await dedupScanner.scanWithReport(mediaDir, [
      ...first,
      { url: '/media-files/b.jpg', type: 'image' },
    ]);
    expect(report).toMatchObject({ cached: 1, newlyHashed: 1, failed: 0 });
    expect(report.groups).toHaveLength(1);
    expect(report.recoverableBytes).toBe(fs.statSync(path.join(mediaDir, 'b.jpg')).size);
  });

  test('rehashes replaced content even when its modification time is restored', async () => {
    const files = [{ url: '/media-files/a.jpg', type: 'image' }];
    await dedupScanner.scanWithReport(mediaDir, files);
    const filename = path.join(mediaDir, 'a.jpg');
    const before = fs.statSync(filename);
    fs.writeFileSync(filename, 'different-sized replacement');
    fs.utimesSync(filename, before.atime, before.mtime);
    const report = await dedupScanner.scanWithReport(mediaDir, files);
    expect(report).toMatchObject({ cached: 0, newlyHashed: 1, failed: 0 });
  });

  test('exact matching works for readable video bytes without decoding', async () => {
    fs.writeFileSync(path.join(mediaDir, 'one.mp4'), 'identical video bytes');
    fs.copyFileSync(path.join(mediaDir, 'one.mp4'), path.join(mediaDir, 'two.mp4'));
    const report = await dedupScanner.scanWithReport(mediaDir, [
      { url: '/media-files/one.mp4', type: 'video' },
      { url: '/media-files/two.mp4', type: 'video' },
    ]);
    expect(report).toMatchObject({ newlyHashed: 2, failed: 0 });
    expect(report.groups).toHaveLength(1);
  });

  test('resumes from checkpointed hashes after an interrupted batch', async () => {
    const files = Array.from({ length: 27 }, (_, i) => {
      const name = `checkpoint-${i}.jpg`;
      fs.copyFileSync(path.join(mediaDir, 'a.jpg'), path.join(mediaDir, name));
      return { url: `/media-files/${name}`, type: 'image' };
    });
    const createReadStream = fs.createReadStream;
    let reads = 0;
    const spy = spyOn(fs, 'createReadStream').mockImplementation((...args) => {
      if (++reads === 26) throw new Error('simulated interruption');
      return createReadStream(...args);
    });
    try {
      await expect(dedupScanner.scanWithReport(mediaDir, files)).rejects.toThrow(
        'simulated interruption',
      );
    } finally {
      spy.mockRestore();
    }
    const report = await dedupScanner.scanWithReport(mediaDir, files);
    expect(report).toMatchObject({ cached: 25, newlyHashed: 2, failed: 0 });
    expect(report.groups[0].files).toHaveLength(27);
  });

  test('returns no groups when nothing matches', async () => {
    const groups = await dedupScanner.scanAndGroup(mediaDir, [
      { url: '/media-files/c.jpg', type: 'image' },
    ]);
    expect(groups).toEqual([]);
  });
});
