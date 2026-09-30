'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function probe(code) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-storage-contract-'));
  try {
    const result = spawnSync('bun', ['-e', code], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ROLLCALL_DATA_DIR: directory },
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    if (result.status !== 0) throw new Error(result.stderr);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('corrupt durable JSON is reported and cannot be overwritten or deleted', () => {
  probe(`
    const assert = require('node:assert/strict');
    const store = require('./lib/sqliteStore');
    const db = new (require('bun:sqlite').Database)(store.DB_FILE);
    db.prepare('INSERT INTO json_store VALUES (?, ?, ?, ?)').run('face-index', 'default', '{broken', 1);
    assert.throws(() => store.get('face-index'), /writes are blocked/);
    assert.throws(() => store.set('face-index', {}), /writes are blocked/);
    assert.throws(() => store.remove('face-index'), /writes are blocked/);
    assert.equal(db.prepare('SELECT value FROM json_store').get().value, '{broken');
    db.close(); store.close();
  `);
});

test('legacy face-index migration is atomic and only writes changed entity rows', () => {
  probe(`
    const assert = require('node:assert/strict');
    const store = require('./lib/sqliteStore');
    const db = new (require('bun:sqlite').Database)(store.DB_FILE);
    const original = { version: 2, faces: [{ id: 'f1', embedding: [1, 2] }], persons: [{ id: 'p1', name: 'Original' }], favorites: ['a.jpg'], favoritePersons: ['p1'], savedCollections: [{ id: 'c1', name: 'Album' }] };
    db.prepare('INSERT INTO json_store VALUES (?, ?, ?, ?)').run('face-index', 'default', JSON.stringify(original), 1);
    assert.deepEqual(store.get('face-index'), original);
    db.exec("CREATE TABLE changed (table_name TEXT); CREATE TRIGGER face_changed AFTER UPDATE ON rollcall_index_faces BEGIN INSERT INTO changed VALUES ('faces'); END; CREATE TRIGGER person_changed AFTER UPDATE ON rollcall_index_persons BEGIN INSERT INTO changed VALUES ('persons'); END;");
    const updated = structuredClone(original); updated.persons[0].name = 'Renamed';
    store.set('face-index', updated);
    assert.deepEqual(db.prepare('SELECT * FROM changed').all(), [{ table_name: 'persons' }]);
    assert.deepEqual(store.get('face-index'), updated);
    assert.deepEqual(JSON.parse(db.prepare('SELECT value FROM json_store').get().value), original);
    const invalid = structuredClone(updated); invalid.faces.push({ id: 'f2' }); invalid.persons = 'invalid';
    assert.throws(() => store.set('face-index', invalid), /Invalid face-index persons/);
    assert.deepEqual(store.get('face-index'), updated);
    db.close(); store.close();
  `);
});

test('malformed legacy files remain intact and block writes', () => {
  probe(`
    const assert = require('node:assert/strict'); const fs = require('node:fs');
    const store = require('./lib/sqliteStore'); const file = require('node:path').join(store.DATA_DIR, 'legacy.json');
    fs.writeFileSync(file, '{broken');
    assert.throws(() => store.importJson('legacy', file, null), /writes are blocked/);
    assert.throws(() => store.set('legacy', {}), /writes are blocked/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken'); store.close();
  `);
});

test('corrupt normalized records block writes and degrade storage health', () => {
  probe(`
    const assert = require('node:assert/strict'); const store = require('./lib/sqliteStore');
    store.set('face-index', { version: 2, persons: [{ id: 'p1' }] });
    const db = new (require('bun:sqlite').Database)(store.DB_FILE);
    db.prepare('UPDATE rollcall_index_persons SET value = ?').run('{broken');
    assert.throws(() => store.get('face-index'), /writes are blocked/);
    assert.equal(store.isHealthy(), false);
    assert.throws(() => store.set('face-index', { persons: [] }), /writes are blocked/);
    assert.equal(db.prepare('SELECT value FROM rollcall_index_persons').get().value, '{broken');
    db.close(); store.close();
  `);
});

test('normalized face-index entities round trip through Node and Bun', () => {
  probe(`
    const assert = require('node:assert/strict'); const store = require('./lib/sqliteStore');
    const original = { version: 2, faces: [{ id: 'f1', embedding: [1, 2] }], persons: [{ id: 'p1', name: 'Before' }], favorites: ['a.jpg'], favoritePersons: ['p1'], savedCollections: [{ id: 'c1' }] };
    store.set('face-index', original);
    const child = require('node:child_process').spawnSync('node', ['-e', "const s=require('./lib/sqliteStore');const v=s.get('face-index');v.persons[0].name='After';s.set('face-index',v);s.close();"], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    original.persons[0].name = 'After';
    assert.deepEqual(store.get('face-index'), original); store.close();
  `);
});
