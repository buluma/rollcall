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
  indexer.reconcileLibrary(files, true);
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
