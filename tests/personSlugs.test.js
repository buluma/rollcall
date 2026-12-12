'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('bun:sqlite');
const { createFaceIndexStore } = require('../lib/faceIndexStore');

test('backfills unique person slugs and preserves them through renames, rebuilds and removal', () => {
  const db = new Database(':memory:');
  try {
    db.exec(
      'CREATE TABLE rollcall_index_persons (entry_key TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, value TEXT NOT NULL)',
    );
    const insert = db.prepare('INSERT INTO rollcall_index_persons VALUES (?, ?, ?)');
    const people = [
      { id: 'p1', name: '@Lyra.Quinn_8' },
      { id: 'p2', name: 'lyra.quinn_8' },
      { id: 'p3', name: 'Person 3', nameSource: 'default' },
      { id: 'lyra.quinn_8-2', name: '' },
    ];
    people.forEach((person, index) => insert.run(person.id, index, JSON.stringify(person)));

    const store = createFaceIndexStore(db);
    expect(store.resolvePersonPath('lyra.quinn_8')).toEqual({ id: 'p1', slug: 'lyra.quinn_8' });
    expect(store.resolvePersonPath('p2')).toEqual({ id: 'p2', slug: 'lyra.quinn_8-3' });
    expect(store.resolvePersonPath('p3')).toEqual({ id: 'p3', slug: null });
    expect(store.resolvePersonPath('@lyra.quinn_8')).toBeNull();

    store.write({ persons: people });
    store.updateEntity('persons', 'p1', (person) => {
      person.name = 'Renamed';
    });
    store.updateEntity('persons', 'p3', (person) => {
      person.name = 'First Name';
      person.nameSource = 'custom';
    });
    expect(store.resolvePersonPath('p1').slug).toBe('lyra.quinn_8');
    expect(store.resolvePersonPath('first-name').id).toBe('p3');
    store.patch({ persons: [...people.slice(1), { id: 'p4', name: '@lyra.quinn_8' }] });
    expect(store.resolvePersonPath('lyra.quinn_8')).toBeNull();
    expect(store.resolvePersonPath('p4').slug).toBe('lyra.quinn_8-4');
    expect(createFaceIndexStore(db).resolvePersonPath('p3').slug).toBe('first-name');
  } finally {
    db.close();
  }
});

// Every process that requires sqliteStore builds this store, so opening an
// already-backfilled database must not need the write lock another process
// may be holding.
test('opening a backfilled database does not take the write lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-slugs-'));
  const file = path.join(dir, 'rollcall.sqlite');
  const db = new Database(file);
  const writer = new Database(file);
  try {
    db.exec(
      'CREATE TABLE rollcall_index_persons (entry_key TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, value TEXT NOT NULL)',
    );
    const insert = db.prepare('INSERT INTO rollcall_index_persons VALUES (?, ?, ?)');
    insert.run('p1', 0, JSON.stringify({ id: 'p1', name: 'Alice' }));
    // Never gets a slug, so it must not count as a pending backfill.
    insert.run('p2', 1, JSON.stringify({ id: 'p2', name: 'Person 2', nameSource: 'default' }));
    createFaceIndexStore(db);
    writer.exec('BEGIN IMMEDIATE');
    expect(createFaceIndexStore(db).resolvePersonPath('alice')).toEqual({
      id: 'p1',
      slug: 'alice',
    });
  } finally {
    if (writer.inTransaction) writer.exec('ROLLBACK');
    writer.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
