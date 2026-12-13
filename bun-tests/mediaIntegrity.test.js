import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-integrity-'));
const root = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = root;
const store = require('../lib/sqliteStore');
const { createIntegrity } = require('../lib/mediaIntegrity');
const indexer = require('../lib/faceIndexer');
const hash = crypto.createHash('sha256').update('good').digest('hex');
const inventory = () => [
  { storageName: 'same.jpg', size: 4, sha256: hash },
  { storageName: 'ok.jpg', size: 4, sha256: hash },
  { storageName: 'gone.jpg' },
  { storageName: 'archive/away.jpg' },
];
fs.mkdirSync(root);
for (const [name, content] of Object.entries({
  'same.jpg': 'evil',
  'ok.jpg': 'good',
  'empty.jpg': '',
  'plain.jpg': 'test',
}))
  fs.writeFileSync(path.join(root, name), content);
afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

test('compares stable bytes only against trusted hashes and tracks metadata without modifying originals', async () => {
  const job = createIntegrity(root, inventory);
  await job.start(true);
  expect(job.status().report).toMatchObject({
    verified: 1,
    mismatch: ['same.jpg'],
    empty: ['empty.jpg'],
    unverified: ['plain.jpg'],
    missing: ['gone.jpg'],
    offline: ['archive'],
    unreadable: [],
  });
  fs.appendFileSync(path.join(root, 'plain.jpg'), '!');
  await job.start(false);
  expect(createIntegrity(root, inventory).status().report).toMatchObject({
    changed: ['plain.jpg'],
    mismatch: [],
    verified: 0,
  });
  expect(fs.readFileSync(path.join(root, 'same.jpg'), 'utf8')).toBe('evil');
  expect(store.get('media-meta')).toBeUndefined();
});

test('scheduled and manual scans share one lock and cancellation preserves the previous report', async () => {
  const job = createIntegrity(root, inventory);
  await job.start(false);
  const last = job.status().report;
  job.schedule(1, true);
  const next = job.status().schedule.next;
  expect(job.tick(next - 1)).toBeUndefined();
  const running = job.tick(next);
  expect(job.status().running).toBe(true);
  expect(job.start(false)).toBe(false);
  job.cancel();
  await running;
  expect(job.status()).toMatchObject({ running: false, state: 'cancelled', report: last });
  const resumed = createIntegrity(root, inventory);
  await resumed.tick(next + 86400000);
  expect(resumed.status().report).toMatchObject({ trigger: 'scheduled', verified: 1 });
});

test('offline root and permission failures are never missing', async () => {
  const job = createIntegrity(root, inventory);
  const original = fs.promises.readdir;
  try {
    for (const [code, kind] of [
      ['ENOENT', 'offline'],
      ['EACCES', 'unreadable'],
    ]) {
      fs.promises.readdir = async () => {
        throw Object.assign(new Error(), { code });
      };
      await job.start(false);
      expect(job.status().report).toMatchObject({ [kind]: ['.'], missing: [] });
    }
  } finally {
    fs.promises.readdir = original;
  }
});

test('an empty nested mount cannot be repaired even with a confirmed preview', () => {
  fs.mkdirSync(path.join(root, 'archive'), { recursive: true });
  indexer._private.saveIndex({
    model: 'test',
    version: 1,
    persons: [],
    faces: [],
    indexedUrls: ['/media-files/archive/away.jpg'],
    indexed: [],
    favoritePersons: [],
  });
  const files = [{ url: '/media-files/ok.jpg' }];
  const preview = indexer.reconcileLibrary(files);
  expect(preview.blockedReason).toContain('storage');
  expect(() =>
    indexer.reconcileLibrary(files, true, {
      previewDigest: preview.previewDigest,
      confirmLargeRepair: true,
    }),
  ).toThrow('storage');
});

test('standalone inventory joins index and metadata paths with active Vault upload hashes', async () => {
  indexer._private.saveIndex({
    persons: [],
    faces: [],
    indexedUrls: ['/media-files/archive/away.jpg'],
    indexed: [],
    favoritePersons: [],
  });
  const vault = require('../lib/vaultStore');
  vault.createItem({
    storageName: 'ok.jpg',
    size: 4,
    sha256: hash,
    type: 'image',
    originalName: 'ok.jpg',
  });
  store.set('media-meta', { 'imported.jpg': { sha256: hash }, 'plain.jpg': { sha256: hash } });
  expect(indexer.integrityInventory().map((item) => item.storageName)).toContain(
    'archive/away.jpg',
  );
  const job = createIntegrity(root, indexer.integrityInventory);
  await job.start(true);
  expect(job.status().report).toMatchObject({
    verified: 1,
    missing: ['imported.jpg'],
    offline: ['archive'],
  });
  expect(job.status().report.unverified).toContain('plain.jpg');
});

test('unreadable files are separate and a cancelled file check cannot replace the report', async () => {
  const job = createIntegrity(root, inventory);
  const open = fs.promises.open;
  try {
    fs.promises.open = async (name, ...args) => {
      if (name.endsWith('ok.jpg')) throw Object.assign(new Error(), { code: 'EACCES' });
      return open(name, ...args);
    };
    await job.start(true);
    const report = job.status().report;
    expect(report.unreadable).toEqual(['ok.jpg']);
    expect(report.missing).not.toContain('ok.jpg');
    fs.promises.open = async (...args) => {
      job.cancel();
      return open(...args);
    };
    await job.start(false);
    expect(job.status()).toMatchObject({ state: 'cancelled', report });
  } finally {
    fs.promises.open = open;
  }
});
