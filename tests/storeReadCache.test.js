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
});
