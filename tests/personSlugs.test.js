'use strict';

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
