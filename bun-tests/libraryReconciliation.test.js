import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-reconcile-'));
process.env.ROLLCALL_DATA_DIR = root;
process.env.ROLLCALL_MEDIA_DIR = root;
const indexer = require('../lib/faceIndexer');
const store = require('../lib/sqliteStore');
const similar = require('../lib/similarShots');
afterAll(() => {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('inspection does not mutate records; repair retains existing files and removes missing references', () => {
  fs.writeFileSync(path.join(root, 'keep.jpg'), 'keep');
  indexer._private.saveIndex({
    model: 'test',
    version: 1,
    persons: [],
    faces: [],
    indexedUrls: ['/media-files/keep.jpg', '/media-files/gone.jpg'],
    indexed: [],
    favoritePersons: [],
  });
  const files = [{ url: '/media-files/keep.jpg' }, { url: '/media-files/new.jpg' }];
  const report = indexer.reconcileLibrary(files);
  expect(report.missing).toEqual(['/media-files/gone.jpg']);
  expect(report.unindexed).toEqual(['/media-files/new.jpg']);
  expect(indexer._private.loadIndex().indexedUrls).toContain('/media-files/gone.jpg');
  expect(() =>
    indexer.reconcileLibrary(files, true, { previewDigest: report.previewDigest }),
  ).toThrow('Confirm the large repair');
  const repaired = indexer.reconcileLibrary(files, true, {
    previewDigest: report.previewDigest,
    confirmLargeRepair: true,
  });
  expect(
    require('../lib/storageRecovery').inspect(
      path.join(root, 'reconciliation-backups', repaired.backup),
    ).ok,
  ).toBe(true);
  expect(indexer._private.loadIndex().indexedUrls).toEqual(['/media-files/keep.jpg']);
  expect(fs.readFileSync(path.join(root, 'keep.jpg'), 'utf8')).toBe('keep');
});

test('similar groups compare against anchor, avoid transitive chains and separate videos', () => {
  const groups = similar.groupShots(
    [
      { url: 'a', type: 'image', hash: '0000000000000000' },
      { url: 'b', type: 'image', hash: '0000000000000001' },
      { url: 'c', type: 'image', hash: '0000000000000003' },
      { url: 'v', type: 'video', hash: '0000000000000000' },
    ],
    1,
  );
  expect(groups).toHaveLength(1);
  expect(groups[0].files.map((file) => file.url)).toEqual(['a', 'b']);
});

test('visual scan reuses signatures and invalidates changed files', async () => {
  const sharp = require('sharp');
  const location = path.join(root, 'shot.png');
  await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } })
    .png()
    .toFile(location);
  const files = [{ url: '/media-files/shot.png', type: 'image' }];
  expect((await similar.scan(files, root, 6, () => {})).reused).toBe(0);
  expect((await similar.scan(files, root, 6, () => {})).reused).toBe(1);
  await sharp({ create: { width: 30, height: 30, channels: 3, background: 'blue' } })
    .png()
    .toFile(location);
  expect((await similar.scan(files, root, 6, () => {})).reused).toBe(0);
});

test('repair refuses an empty mount and a stale preview', () => {
  const emptyReport = indexer.reconcileLibrary([]);
  expect(emptyReport.blockedReason).toContain('Library is empty');
  expect(() =>
    indexer.reconcileLibrary([], true, { previewDigest: emptyReport.previewDigest }),
  ).toThrow('Library is empty');
  expect(() =>
    indexer.reconcileLibrary([{ url: '/media-files/keep.jpg' }], true, { previewDigest: 'stale' }),
  ).toThrow('Inspect again');
});

test('audit and assignment changes roll back together', () => {
  const before = store.readFaceIndex(['favoritePersons']).favoritePersons;
  expect(() =>
    store.transaction(() => {
      store.set('operation-history', { type: 'test' }, 'rollback-test');
      store.patchFaceIndex({ favoritePersons: ['should-not-commit'] });
      throw new Error('Abort transaction');
    }),
  ).toThrow('Abort transaction');
  expect(store.get('operation-history', 'rollback-test')).toBeUndefined();
  expect(store.readFaceIndex(['favoritePersons']).favoritePersons).toEqual(before);
});

test('similar results persist and cancellation leaves the last successful report intact', async () => {
  const files = [{ url: '/media-files/shot.png', type: 'image' }];
  const report = await similar.scan(files, root, 6, () => {});
  expect(similar.loadReport(root).completedAt).toBe(report.completedAt);
  const controller = new globalThis.AbortController();
  await expect(
    similar.scan(
      files,
      root,
      6,
      (progress) => {
        if (progress.phase === 'comparing') controller.abort();
      },
      controller.signal,
    ),
  ).rejects.toThrow('Scan cancelled');
  expect(similar.loadReport(root).completedAt).toBe(report.completedAt);
});

test('a cached visual scan does not rewrite unchanged fingerprints', async () => {
  const files = [{ url: '/media-files/shot.png', type: 'image' }];
  await similar.scan(files, root, 6, () => {});
  const original = store.set;
  let cacheWrites = 0;
  store.set = (namespace, ...args) => {
    if (namespace === 'similar-shots-hashes') cacheWrites++;
    return original(namespace, ...args);
  };
  try {
    expect((await similar.scan(files, root, 6, () => {})).reused).toBe(1);
    expect(cacheWrites).toBe(0);
  } finally {
    store.set = original;
  }
});

test('metric grouping agrees with exhaustive anchor matching', () => {
  const dedup = require('../lib/dedupScanner');
  let seed = 123456;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed.toString(16).padStart(8, '0');
  };
  const files = Array.from({ length: 150 }, (_, index) => ({
    url: String(index),
    type: index % 3 ? 'image' : 'video',
    hash: next() + next(),
  }));
  files.push(...files.slice(0, 20).map((file) => ({ ...file, url: file.url + '-copy' })));
  for (const threshold of [0, 6, 12]) {
    const expected = [];
    for (const file of files) {
      const group = expected.find(
        (items) =>
          items[0].type === file.type &&
          dedup.hammingDistance(items[0].hash, file.hash) <= threshold,
      );
      if (group) group.push(file);
      else expected.push([file]);
    }
    expect(
      similar.groupShots(files, threshold).map((group) => group.files.map((file) => file.url)),
    ).toEqual(
      expected.filter((group) => group.length > 1).map((group) => group.map((file) => file.url)),
    );
  }
});

test('removed folders are excluded from repair unless the confirmed preview included them', () => {
  for (const dir of ['shows', 'old']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'shows', 'live.jpg'), 'live');
  const kept = ['/media-files/keep.jpg', '/media-files/shows/live.jpg'];
  const removed = ['/media-files/old/a.jpg', '/media-files/old/b.jpg', '/media-files/gone/c.jpg'];
  indexer._private.saveIndex({
    model: 'test',
    version: 1,
    persons: [],
    faces: [],
    indexedUrls: [...kept, '/media-files/shows/stale.jpg', ...removed],
    indexed: [],
    favoritePersons: [],
  });
  const files = kept.map((url) => ({ url }));
  const repair = (options) =>
    indexer.reconcileLibrary(files, true, { confirmLargeRepair: true, ...options });
  const preview = indexer.reconcileLibrary(files);
  expect(preview).toMatchObject({
    blockedReason: null,
    missing: ['/media-files/shows/stale.jpg'],
    includeRemovedFolders: false,
  });
  expect(preview.removedFolders.toSorted((a, b) => a.folder.localeCompare(b.folder))).toEqual([
    { folder: '/media-files/gone', count: 1 },
    { folder: '/media-files/old', count: 2 },
  ]);
  // Including them needs a preview that included them.
  expect(() =>
    repair({ previewDigest: preview.previewDigest, includeRemovedFolders: true }),
  ).toThrow('Inspect again');
  repair({ previewDigest: preview.previewDigest });
  expect(indexer._private.loadIndex().indexedUrls).toEqual([...kept, ...removed]);

  const included = indexer.reconcileLibrary(files, false, { includeRemovedFolders: true });
  expect(included.missing.toSorted()).toEqual(removed.toSorted());
  expect(() => repair({ previewDigest: included.previewDigest })).toThrow('Inspect again');
  // An offline (empty) media root still blocks, whatever was confirmed.
  expect(() =>
    indexer.reconcileLibrary([], true, {
      previewDigest: included.previewDigest,
      includeRemovedFolders: true,
    }),
  ).toThrow('Library is empty');
  repair({ previewDigest: included.previewDigest, includeRemovedFolders: true });
  expect(indexer._private.loadIndex().indexedUrls).toEqual(kept);
});

test('an unreadable indexed folder still blocks every repair', () => {
  const locked = path.join(root, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'x.jpg'), 'x');
  indexer._private.saveIndex({
    model: 'test',
    version: 1,
    persons: [],
    faces: [],
    indexedUrls: ['/media-files/keep.jpg', '/media-files/locked/x.jpg', '/media-files/lost.jpg'],
    indexed: [],
    favoritePersons: [],
  });
  const files = [{ url: '/media-files/keep.jpg' }];
  fs.chmodSync(locked, 0o000);
  try {
    for (const includeRemovedFolders of [false, true]) {
      const preview = indexer.reconcileLibrary(files, false, { includeRemovedFolders });
      expect(preview.blockedReason).toContain('storage');
      expect(() =>
        indexer.reconcileLibrary(files, true, {
          previewDigest: preview.previewDigest,
          confirmLargeRepair: true,
          includeRemovedFolders,
        }),
      ).toThrow('storage');
    }
  } finally {
    fs.chmodSync(locked, 0o755);
  }
  expect(indexer._private.loadIndex().indexedUrls).toContain('/media-files/lost.jpg');
});
