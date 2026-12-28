'use strict';

// /api/media/media-list reuses the parsed media metadata and the Vault path
// index between requests (RC-54). These tests pin when that reuse must stop:
// after any write through this process and after a commit by another SQLite
// connection (a script, or a second process on the same data directory).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('bun:sqlite');

describe('cached store reads', () => {
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-read-cache-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    require('../lib/sqliteStore').close();
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  // A second connection, as another process would have.
  function writeExternally(namespace, value) {
    const other = new Database(path.join(dataDir, 'rollcall.sqlite'));
    other
      .prepare(
        `INSERT INTO json_store (namespace, key, value, updated_at) VALUES (?, 'default', ?, 0)
         ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value`,
      )
      .run(namespace, JSON.stringify(value));
    other.close();
  }

  test('the change token moves on local writes and on commits by another connection', () => {
    const store = require('../lib/sqliteStore');
    const initial = store.changeToken();
    expect(store.changeToken()).toBe(initial);

    store.set('media-meta', { 'a.jpg': {} });
    const afterSet = store.changeToken();
    expect(afterSet).not.toBe(initial);

    store.remove('media-meta');
    const afterRemove = store.changeToken();
    expect(afterRemove).not.toBe(afterSet);

    writeExternally('media-meta', {});
    expect(store.changeToken()).not.toBe(afterRemove);
  });

  test('discovered media metadata is reused until the store changes', () => {
    const meta = require('../lib/mediaMeta');
    meta.setMediaMeta('a.jpg', { createdAt: 100 });
    // The first scan writes the discovery baseline; later scans write nothing.
    meta.recordDiscoveredMedia(['a.jpg']);
    const settled = meta.recordDiscoveredMedia(['a.jpg']);
    expect(meta.recordDiscoveredMedia(['a.jpg'])).toBe(settled);

    meta.setMediaMeta('a.jpg', { description: 'local edit' });
    const afterLocal = meta.recordDiscoveredMedia(['a.jpg']);
    expect(afterLocal['a.jpg'].description).toBe('local edit');

    writeExternally('media-meta', {
      ...afterLocal,
      'a.jpg': { ...afterLocal['a.jpg'], description: 'external edit' },
    });
    expect(meta.recordDiscoveredMedia(['a.jpg'])['a.jpg'].description).toBe('external edit');
  });

  test('a newly discovered file is still recorded while metadata is reused', () => {
    const meta = require('../lib/mediaMeta');
    meta.recordDiscoveredMedia(['a.jpg']);
    meta.recordDiscoveredMedia(['a.jpg']);
    const withNew = meta.recordDiscoveredMedia(['a.jpg', 'b.jpg']);
    expect(withNew['b.jpg'].provenance).toMatchObject({ arrivalBasis: 'discovered' });
    expect(meta.getMediaMeta('b.jpg').provenance).toEqual(withNew['b.jpg'].provenance);
  });

  test('the shared metadata read is reused until the store changes', () => {
    const meta = require('../lib/mediaMeta');
    meta.setMediaMeta('a.jpg', { createdAt: 100 });
    const first = meta.getSharedMediaMeta();
    expect(meta.getSharedMediaMeta()).toBe(first);
    meta.setMediaMeta('a.jpg', { description: 'local edit' });
    expect(meta.getSharedMediaMeta()['a.jpg'].description).toBe('local edit');
  });

  test('scan results do not share nested objects with the reused metadata', () => {
    const meta = require('../lib/mediaMeta');
    meta.setMediaMeta('a.jpg', { stats: { plays: 1 } });
    const shared = meta.recordDiscoveredMedia(['a.jpg']);
    const out = meta.applyMediaMeta({}, shared['a.jpg']);
    out.stats.plays = 99;
    out.provenance.method = 'changed';
    const again = meta.recordDiscoveredMedia(['a.jpg']);
    expect(again['a.jpg'].stats.plays).toBe(1);
    expect(again['a.jpg'].provenance.method).toBe('filesystem');
  });

  test('Vault decoration follows local saves and commits by another connection', () => {
    const vaultStore = require('../lib/vaultStore');
    const url = '/media-files/a.jpg';
    expect(vaultStore.decorate([{ url }])[0].vaultId).toBeUndefined();

    const item = vaultStore.createItem({
      storageName: 'a.jpg',
      originalName: 'a.jpg',
      type: 'image',
      size: 1,
      sha256: 'x',
    });
    expect(vaultStore.decorate([{ url }])[0].vaultId).toBe(item.id);

    const vault = require('../lib/sqliteStore').get('vault');
    writeExternally('vault', { ...vault, items: {} });
    expect(vaultStore.decorate([{ url }])[0].vaultId).toBeUndefined();
  });

  // RC-167: the finished library list is reused as well, metadata included.
  describe('the library list', () => {
    let mediaDir;
    let scanner;
    let vaultStore;

    beforeEach(() => {
      mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-read-cache-media-'));
      process.env.ROLLCALL_MEDIA_DIR = mediaDir;
      addFile('a.jpg');
      addFile('b.jpg');
      scanner = require('../lib/mediaScanner');
      vaultStore = require('../lib/vaultStore');
      list();
      list();
    });
    afterEach(() => {
      fs.rmSync(mediaDir, { recursive: true, force: true });
    });

    // Aged, so the folder counts as settled and is remembered.
    function addFile(name) {
      const old = Date.now() / 1000 - 600;
      fs.writeFileSync(path.join(mediaDir, name), name);
      fs.utimesSync(path.join(mediaDir, name), old, old);
      fs.utimesSync(mediaDir, old, old);
    }
    function list() {
      const files = [];
      expect(scanner.listMediaDir(mediaDir, mediaDir, files)).toBe(true);
      return files;
    }
    const find = (files, name) => files.find((file) => file.url === `/media-files/${name}`);

    test('is reused while neither the folders nor the database changed', () => {
      const first = list();
      const second = list();
      expect(second).not.toBe(first);
      expect(second.map((file, i) => file === first[i])).toEqual([true, true]);
    });

    test('follows metadata written here, by another connection, and removed', () => {
      const meta = require('../lib/mediaMeta');
      meta.setMediaMeta('b.jpg', { description: 'local edit', createdAt: 5e9 });
      expect(list().map((file) => file.url)).toEqual(['/media-files/b.jpg', '/media-files/a.jpg']);
      expect(find(list(), 'b.jpg').description).toBe('local edit');

      const stored = meta.getAllMediaMeta();
      writeExternally('media-meta', {
        ...stored,
        'b.jpg': { ...stored['b.jpg'], description: 'external edit' },
      });
      expect(find(list(), 'b.jpg').description).toBe('external edit');

      meta.deleteMediaMeta('b.jpg');
      expect(find(list(), 'b.jpg').description).toBeUndefined();
    });

    test('shows new and deleted files, with provenance for the new one', () => {
      addFile('c.jpg');
      expect(find(list(), 'c.jpg').provenance.arrivalBasis).toBe('discovered');
      fs.rmSync(path.join(mediaDir, 'a.jpg'));
      expect(find(list(), 'a.jpg')).toBeUndefined();
    });

    test('Vault moves show on a reused list', () => {
      const vaulted = () =>
        vaultStore
          .decorate(list())
          .filter((file) => file.vaultId)
          .map((file) => file.url);
      expect(vaulted()).toEqual([]);
      const item = vaultStore.createItem({
        storageName: 'a.jpg',
        originalName: 'a.jpg',
        type: 'image',
        size: 5,
        sha256: 'x',
      });
      expect(vaulted()).toEqual(['/media-files/a.jpg']);
      list();
      vaultStore.releaseFiles([item.storageName]);
      expect(vaulted()).toEqual([]);
    });

    test('a write while the list is being built is not missed', () => {
      const meta = require('../lib/mediaMeta');
      meta.setMediaMeta('a.jpg', { description: 'first' });
      const apply = meta.applyMediaMeta;
      const spy = jest.spyOn(meta, 'applyMediaMeta').mockImplementationOnce((out, stored) => {
        const all = meta.getAllMediaMeta();
        writeExternally('media-meta', {
          ...all,
          'a.jpg': { ...all['a.jpg'], description: 'second' },
        });
        return apply(out, stored);
      });
      list();
      spy.mockRestore();
      expect(find(list(), 'a.jpg').description).toBe('second');
    });
  });
});
