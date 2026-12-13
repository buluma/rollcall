import { test, expect, afterAll, spyOn } from 'bun:test';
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
    unverified: 1,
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
  // The empty folder is reported separately and left out of the repair.
  expect(preview).toMatchObject({
    blockedReason: null,
    missing: [],
    removedFolders: [{ folder: '/media-files/archive', count: 1 }],
  });
  expect(() =>
    indexer.reconcileLibrary(files, true, {
      previewDigest: preview.previewDigest,
      confirmLargeRepair: true,
      includeRemovedFolders: true,
    }),
  ).toThrow('Inspect again');
  indexer.reconcileLibrary(files, true, {
    previewDigest: preview.previewDigest,
    confirmLargeRepair: true,
  });
  expect(indexer._private.loadIndex().indexedUrls).toEqual(['/media-files/archive/away.jpg']);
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
  // plain.jpg's scanner hash is untrusted, so it is never compared and cannot
  // mismatch. Its earlier unaccepted change is still reported.
  expect(job.status().report).toMatchObject({
    verified: 1,
    missing: ['imported.jpg'],
    offline: ['archive'],
    mismatch: [],
    changed: ['plain.jpg'],
    unverified: 1,
  });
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

// Each test below checks its own folder; a run only keeps signatures for files it saw.
function folder(name, files = {}) {
  const dir = path.join(data, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

test('changed files stay reported on every run until accepted, then the next run is clean', async () => {
  const dir = folder('accept', { 'one.jpg': 'one', 'two.jpg': 'two' });
  const job = createIntegrity(dir, () => []);
  await job.start(false);
  expect(job.status().report.changed).toEqual([]);
  fs.appendFileSync(path.join(dir, 'one.jpg'), '!');
  fs.appendFileSync(path.join(dir, 'two.jpg'), '!');
  await job.start(false);
  expect(job.status().report.changed.toSorted()).toEqual(['one.jpg', 'two.jpg']);
  await job.start(false);
  const { completedAt, changed } = job.status().report;
  expect(changed.toSorted()).toEqual(['one.jpg', 'two.jpg']);
  await expect(job.accept(completedAt - 1)).rejects.toThrow('Refresh');
  await expect(job.accept(completedAt, ['other.jpg'])).rejects.toThrow('not reported');
  await job.accept(completedAt, ['one.jpg']);
  expect(job.status().report).toMatchObject({ changed: ['two.jpg'], counts: { changed: 1 } });
  await job.accept(completedAt);
  expect(createIntegrity(dir, () => []).status().report.changed).toEqual([]);
  await job.start(false);
  expect(job.status().report).toMatchObject({ changed: [], unverified: 2 });
  expect(fs.readFileSync(path.join(dir, 'one.jpg'), 'utf8')).toBe('one!');
});

test('accepting a size that differs from the Vault record clears it on later runs', async () => {
  const dir = folder('accept-vault', { 'vault.jpg': 'resized' });
  const job = createIntegrity(dir, () => [{ storageName: 'vault.jpg', size: 3 }]);
  await job.start(false);
  await job.start(false);
  expect(job.status().report.changed).toEqual(['vault.jpg']);
  await job.accept(job.status().report.completedAt);
  await job.start(false);
  expect(job.status().report).toMatchObject({ changed: [], unverified: 1 });
  fs.appendFileSync(path.join(dir, 'vault.jpg'), '!');
  await job.start(false);
  expect(job.status().report.changed).toEqual(['vault.jpg']);
});

test('a running check refuses acceptance', async () => {
  const dir = folder('accept-running', { 'a.jpg': 'a' });
  const job = createIntegrity(dir, () => []);
  await job.start(false);
  const { completedAt } = job.status().report;
  const running = job.start(false);
  await expect(job.accept(completedAt)).rejects.toThrow('running');
  await running;
});

test('a file deleted mid-scan is missing when expected, dropped otherwise and never offline', async () => {
  const dir = folder('vanish', {
    'keep.jpg': 'keep',
    'gone.jpg': 'gone',
    'stray.jpg': 'stray',
    'sub/only.jpg': 'only',
  });
  const job = createIntegrity(dir, () => [
    { storageName: 'keep.jpg' },
    { storageName: 'gone.jpg' },
    { storageName: 'sub/only.jpg' },
  ]);
  const open = fs.promises.open;
  try {
    fs.promises.open = async (name, ...args) => {
      if (/(gone|stray)\.jpg$/.test(name)) fs.rmSync(name);
      if (name.endsWith('only.jpg')) fs.rmSync(path.dirname(name), { recursive: true });
      return open(name, ...args);
    };
    await job.start(false);
  } finally {
    fs.promises.open = open;
  }
  // Only the folder that disappeared is unavailable; a readable folder proves absence.
  expect(job.status().report).toMatchObject({
    missing: ['gone.jpg'],
    offline: ['sub'],
    unreadable: [],
    unverified: 1,
  });
});

test('inventory changes during a check do not produce missing findings', async () => {
  const dir = folder('inventory', { 'present.jpg': 'here' });
  let reads = 0;
  // removed.jpg leaves the index during the check; late.jpg arrives during it.
  const inventory = () =>
    reads++ ? [{ storageName: 'late.jpg' }] : [{ storageName: 'removed.jpg' }];
  const job = createIntegrity(dir, inventory);
  await job.start(false);
  expect(reads).toBe(2);
  expect(job.status().report).toMatchObject({ missing: [], offline: [] });
});

test('status sends counts and at most 100 entries per category while SQLite keeps full lists', () => {
  const many = Array.from({ length: 250 }, (_, i) => `folder/file-${i}.jpg`);
  store.set('integrity-report', {
    trigger: 'manual',
    verify: false,
    missing: many,
    offline: [],
    unreadable: many,
    empty: [],
    changed: many,
    unverified: 250,
    mismatch: many,
    verified: 0,
    completedAt: 1,
    total: 1000,
  });
  const { report } = createIntegrity(folder('shape'), () => []).status();
  expect(report.counts).toEqual({
    offline: 0,
    unreadable: 250,
    missing: 250,
    empty: 0,
    mismatch: 250,
    changed: 250,
    unverified: 250,
  });
  expect(report.missing).toEqual(many.slice(0, 100));
  for (const key of ['offline', 'unreadable', 'missing', 'empty', 'mismatch', 'changed'])
    expect(report[key].length).toBeLessThanOrEqual(100);
  expect(report.unverified).toBe(250);
  expect(JSON.stringify(report).length).toBeLessThan(12000);
  expect(store.get('integrity-report').missing).toHaveLength(250);
});

test('scheduled checks wait for background work and keep the saved time of day', async () => {
  const job = createIntegrity(folder('schedule'), () => []);
  const at = (date, hour) => new Date(2026, 0, date, hour).getTime();
  job.schedule(1, false, at(10, 3));
  const due = job.status().schedule.next;
  expect(due).toBe(at(11, 3));
  expect(job.tick(due, true)).toBeUndefined();
  expect(job.status()).toMatchObject({ running: false, schedule: { next: due } });
  await job.tick(at(11, 8));
  expect(job.status().schedule.next).toBe(at(12, 3));
  await job.tick(at(15, 4));
  expect(job.status().schedule.next).toBe(at(16, 3));
  job.schedule(7, false, at(10, 3));
  await job.tick(at(31, 22));
  expect(job.status().schedule.next).toBe(at(38, 3));
});

test('signatures are kept only for files seen or under a folder that failed this run', async () => {
  const dir = folder('signatures', { 'again.jpg': 'one', 'sub/kept.jpg': 'kept' });
  const job = createIntegrity(dir, () => []);
  await job.start(false);
  fs.rmSync(path.join(dir, 'again.jpg'));
  const readdir = fs.promises.readdir;
  try {
    fs.promises.readdir = async (name, ...args) => {
      if (name.endsWith('sub')) throw Object.assign(new Error(), { code: 'EACCES' });
      return readdir(name, ...args);
    };
    await job.start(false);
  } finally {
    fs.promises.readdir = readdir;
  }
  expect(Object.keys(store.get('integrity-metadata'))).toEqual(['sub/kept.jpg']);
  fs.writeFileSync(path.join(dir, 'again.jpg'), 'recreated');
  fs.appendFileSync(path.join(dir, 'sub', 'kept.jpg'), '!');
  await job.start(false);
  expect(job.status().report).toMatchObject({ changed: ['sub/kept.jpg'], unverified: 1 });
});

test('a failed check logs the storage error message', async () => {
  const logger = require('../lib/logger');
  const spy = spyOn(logger, 'error').mockImplementation(() => {});
  try {
    const job = createIntegrity(folder('failure'), () => {
      throw Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO' });
    });
    await job.start(false);
    expect(job.status().state).toBe('failed');
    expect(spy).toHaveBeenCalledWith('Integrity check failed: Error: EIO: i/o error, scandir');
  } finally {
    spy.mockRestore();
  }
});

test('symlinks at expected paths are unreadable and never followed', async () => {
  const dir = folder('links', { 'real.jpg': 'good', 'swap.jpg': 'swap' });
  fs.symlinkSync(path.join(dir, 'real.jpg'), path.join(dir, 'link.jpg'));
  const job = createIntegrity(dir, () => [
    { storageName: 'link.jpg' },
    { storageName: 'swap.jpg', size: 4, sha256: hash },
  ]);
  const open = fs.promises.open;
  try {
    // Replaced by a link to matching bytes after the walk saw a regular file.
    fs.promises.open = async (name, ...args) => {
      if (name.endsWith('swap.jpg')) {
        fs.rmSync(name);
        fs.symlinkSync(path.join(dir, 'real.jpg'), name);
      }
      return open(name, ...args);
    };
    await job.start(true);
  } finally {
    fs.promises.open = open;
  }
  const report = job.status().report;
  expect(report.unreadable.toSorted()).toEqual(['link.jpg', 'swap.jpg']);
  expect(report).toMatchObject({ missing: [], verified: 0 });
});
