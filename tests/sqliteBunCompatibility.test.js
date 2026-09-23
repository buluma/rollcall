'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

test('Bun reads and writes an existing Node SQLite store', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-sqlite-bun-'));
  const file = path.join(dataDir, 'rollcall.sqlite');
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

    const script = `
      const assert = require('node:assert/strict');
      const store = require('./lib/sqliteStore');
      assert.deepEqual(store.get('existing'), { v: 1 });
      store.set('existing', { v: 2 });
      store.set('new', ['bun']);
      store.remove('new');
      store.close();
    `;
    const result = spawnSync('bun', ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ROLLCALL_DATA_DIR: dataDir },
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
        updatedDb.prepare('SELECT value FROM json_store WHERE namespace = ?').get('new'),
      ).toBeUndefined();
    } finally {
      updatedDb.close();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
