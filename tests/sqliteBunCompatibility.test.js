'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = process.versions.bun ? require('bun:sqlite').Database : require('better-sqlite3');

test('Bun reads and writes an existing Node SQLite store', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-sqlite-bun-'));
  const file = path.join(dataDir, 'rollcall.sqlite');
  const legacyFile = path.join(dataDir, 'legacy-media-meta.json');
  try {
    const nodeDb = new Database(file);
    nodeDb.exec(`
      CREATE TABLE json_store (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, key)
      )
    `);
    nodeDb
      .prepare('INSERT INTO json_store VALUES (?, ?, ?, ?)')
      .run('existing', 'default', '{"v":1}', 1);
    nodeDb.close();
    fs.writeFileSync(legacyFile, JSON.stringify({ 'sample.jpg': { createdAt: 123 } }));

    const script = `
      const assert = require('node:assert/strict');
      const { Database } = require('bun:sqlite');
      const store = require('./lib/sqliteStore');
      const mediaMeta = require('./lib/mediaMeta');
      const vaultStore = require('./lib/vaultStore');
      const db = new Database(store.DB_FILE);
      assert.deepEqual(store.get('existing'), { v: 1 });
      assert.equal(db.query('PRAGMA journal_mode').get().journal_mode, 'wal');
      store.set('existing', { v: 2 });
      store.set('new', ['bun']);
      store.remove('new');

      mediaMeta.setMediaMeta('bun-probe.jpg', { author: 'Bun' });
      assert.deepEqual(mediaMeta.getMediaMeta('bun-probe.jpg'), { author: 'Bun' });
      const vaultItem = vaultStore.createItem({
        storageName: 'bun-probe.jpg',
        originalName: 'probe.jpg',
        type: 'image/jpeg',
        size: 1,
        sha256: 'probe-hash',
      });
      assert.equal(vaultStore.list()[0].id, vaultItem.id);

      const legacyFile = process.env.ROLLCALL_TEST_LEGACY_JSON;
      assert.deepEqual(
        store.importJson('legacy-media-meta', legacyFile, null),
        { 'sample.jpg': { createdAt: 123 } },
      );

      const update = db.prepare(
        'UPDATE json_store SET value = ? WHERE namespace = ? AND key = ?',
      );
      const failAfterUpdate = db.transaction(() => {
        update.run('{"v":"must-roll-back"}', 'existing', 'default');
        throw new Error('rollback probe');
      });
      assert.throws(() => failAfterUpdate(), /rollback probe/);
      assert.equal(db.inTransaction, false);
      db.close();
      store.close();
    `;
    const result = spawnSync('bun', ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        ROLLCALL_DATA_DIR: dataDir,
        ROLLCALL_TEST_LEGACY_JSON: legacyFile,
      },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');

    const updatedDb = new Database(file, { readonly: true });
    try {
      expect(
        JSON.parse(
          updatedDb.prepare('SELECT value FROM json_store WHERE namespace = ?').get('existing')
            .value,
        ),
      ).toEqual({ v: 2 });
      expect(
        JSON.parse(
          updatedDb
            .prepare('SELECT value FROM json_store WHERE namespace = ?')
            .get('legacy-media-meta').value,
        ),
      ).toEqual({ 'sample.jpg': { createdAt: 123 } });
      expect(
        updatedDb.prepare('SELECT value FROM json_store WHERE namespace = ?').get('new') ??
          undefined,
      ).toBeUndefined();
      expect(
        JSON.parse(
          updatedDb.prepare('SELECT value FROM json_store WHERE namespace = ?').get('media-meta')
            .value,
        ),
      ).toEqual({ 'bun-probe.jpg': { author: 'Bun' } });
      const vault = JSON.parse(
        updatedDb.prepare('SELECT value FROM json_store WHERE namespace = ?').get('vault').value,
      );
      expect(Object.values(vault.items)).toEqual([
        expect.objectContaining({ storageName: 'bun-probe.jpg', originalName: 'probe.jpg' }),
      ]);
      expect(fs.existsSync(legacyFile)).toBe(false);
      expect(fs.readFileSync(`${legacyFile}.migrated`, 'utf8')).toBe(
        JSON.stringify({ 'sample.jpg': { createdAt: 123 } }),
      );
    } finally {
      updatedDb.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
