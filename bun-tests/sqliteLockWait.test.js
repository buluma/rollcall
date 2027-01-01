import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const root = path.join(import.meta.dir, '..');
const HOLD_MS = 400;
let dataDir;

// Holds the write lock from another process while `operation` runs against the
// store. SQLite waits synchronously, so the holder cannot share this process.
const PROBE = `
  const store = require('./lib/sqliteStore');
  const holder = Bun.spawn(['bun', '-e', process.env.HOLDER], { stdout: 'pipe', stderr: 'inherit' });
  await holder.stdout.getReader().read();
  const run = new Function('store', process.env.OPERATION);
  run(store);
  if ((await holder.exited) !== 0) throw new Error('lock holder failed');
  store.close();
`;
const HOLDER = `
  const { Database } = require('bun:sqlite');
  const db = new Database(process.env.ROLLCALL_DATA_DIR + '/rollcall.sqlite');
  db.exec('BEGIN IMMEDIATE');
  db.exec("INSERT OR REPLACE INTO json_store VALUES ('holder', 'default', '1', 1)");
  console.log('held');
  await Bun.sleep(${HOLD_MS});
  db.exec('COMMIT');
  db.close();
`;

function runBun(script, env = {}) {
  const result = spawnSync('bun', ['-e', script], {
    cwd: root,
    env: { ...process.env, ROLLCALL_DATA_DIR: dataDir, ...env },
  });
  expect(result.stderr.toString()).toBe('');
  expect(result.status).toBe(0);
}

beforeAll(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-lock-wait-'));
  runBun(`
    const store = require('./lib/sqliteStore');
    store.set('face-index', {
      version: 1, model: 'm', dim: 1, faces: [], favorites: [], favoritePersons: [],
      savedCollections: [], persons: [{ id: 'p1', name: 'Before' }],
    });
    store.set('counter', 1);
    store.set('album', store.momentAlbums.createAlbum('Clips').id);
    store.set('file-album', store.fileAlbums.create('Trip').id);
    store.close();
  `);
});

afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const clip = "{ mediaUrl: '/media-files/a.mp4', start: 1, end: 2 }";

// All but the first read before they write. SQLite does not wait when a
// transaction that began as a read asks for the write lock.
test.each([
  ['a plain write', "store.set('plain', 1)"],
  [
    'a store transaction',
    "store.transaction(() => store.set('counter', store.get('counter') + 1))",
  ],
  ['a face index write', "store.set('face-index', store.get('face-index'))"],
  ['a face index patch', 'store.patchFaceIndex({ lastIndexed: 5 })'],
  [
    'a face index entity update',
    "store.updateFaceIndexEntity('persons', 'p1', (person) => { person.name = 'After'; })",
  ],
  ['adding a moment', `store.momentAlbums.addEntry(store.get('album'), ${clip})`],
  [
    'editing a moment',
    "const id = store.get('album'); store.momentAlbums.updateEntry(id, store.momentAlbums.getAlbum(id).entries[0].id, { end: 3 })",
  ],
  [
    'reordering moments',
    "const id = store.get('album'); store.momentAlbums.reorderEntries(id, store.momentAlbums.getAlbum(id).entries.map((entry) => entry.id))",
  ],
  [
    'adding files to an album',
    "if (store.fileAlbums.addFiles(store.get('file-album'), ['a.jpg']) !== 1) throw new Error('not added')",
  ],
])('%s waits for another process to release the write lock', (_name, operation) => {
  runBun(PROBE, { HOLDER, OPERATION: operation });
});

test('writes made while waiting are all kept', () => {
  const db = new Database(path.join(dataDir, 'rollcall.sqlite'), { readonly: true });
  try {
    const value = (namespace) =>
      db.query('SELECT value FROM json_store WHERE namespace = ?').get(namespace)?.value;
    expect(value('plain')).toBe('1');
    expect(value('counter')).toBe('2');
    expect(JSON.parse(db.query('SELECT value FROM rollcall_index_persons').get().value).name).toBe(
      'After',
    );
    expect(db.query('SELECT end_sec FROM moment_entries').get().end_sec).toBe(3);
  } finally {
    db.close();
  }
});
