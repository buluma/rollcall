// The stored faces that stay in memory between reads (RC-206). Whatever writes
// to the table, a read has to give what is on disk.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-face-rows-'));
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = path.join(data, 'media');
const store = require('../lib/sqliteStore');
const { loadIndex, saveIndex } = require('../lib/faceIndexer')._private;

const other = new Database(path.join(data, 'rollcall.sqlite'));
const face = (n, more) => ({
  id: `f${n}`,
  personId: n % 2 ? 'odd' : 'even',
  mediaUrl: `/media-files/${n}.jpg`,
  frameSec: null,
  qualityScore: 0.5,
  embedding: Array.from({ length: 512 }, (_, i) => Math.fround(((n * 7 + i) % 97) / 97)),
  ...more,
});
const person = (id) => ({ id, name: id, mediaUrls: [], centroid: [], faceCount: 3 });
const index = (faces) => ({
  ...loadIndex([]),
  faces,
  persons: [person('odd'), person('even')],
});
const plain = (faces) =>
  faces.map((item) => ({ ...item, embedding: Array.from(item.embedding, Math.fround) }));
const onDisk = () =>
  other
    .query('SELECT value FROM rollcall_index_faces ORDER BY ordinal')
    .all()
    .map(({ value }) => JSON.parse(value));
const inMemory = () => plain(store.readSharedFaceIndex(['faces']).faces);
const ids = () => inMemory().map(({ id }) => id);

beforeEach(() => {
  store.remove('face-index');
  saveIndex(index([1, 2, 3, 4, 5, 6].map((n) => face(n))));
  inMemory();
});
afterAll(() => {
  other.close();
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

describe('a read after a write gives what is on disk', () => {
  test.each([
    ['one face', () => store.updateFaceIndexEntity('faces', 'f2', (row) => (row.score = 9))],
    ['portrait scores', () => store.updatePortraitScores('odd', { f1: 0.25, f3: 0.75 })],
    ['removed faces', () => store.removeFaceIndexEntities('faces', ['f1', 'f6'])],
    ['the faces of a deleted file', () => store.removeFacesOfMedia(['/media-files/3.jpg'])],
    ['selected fields', () => store.patchFaceIndex({ faces: [face(4), face(9), face(2)] })],
    [
      'a whole index',
      () => {
        const read = loadIndex();
        read.faces[1].personId = 'odd';
        read.faces.splice(3, 1);
        read.faces.push(face(7));
        saveIndex(read);
      },
    ],
    [
      'another process',
      () =>
        other.run(
          `UPDATE rollcall_index_faces SET value = json_set(value, '$.score', 3) WHERE entry_key = 'f5'`,
        ),
    ],
    [
      'another process that removes one',
      () => other.run('DELETE FROM rollcall_index_faces WHERE entry_key = ?', ['f2']),
    ],
  ])('%s', (_, write) => {
    const before = onDisk();
    write();
    expect(onDisk()).not.toEqual(before);
    expect(inMemory()).toEqual(onDisk());
  });

  test('everything', () => {
    store.remove('face-index');
    expect(store.readSharedFaceIndex(['faces'])).toBeUndefined();
    saveIndex(index([face(8)]));
    expect(ids()).toEqual(['f8']);
  });
});

test('a transaction that is rolled back leaves no trace, also when it read', () => {
  const before = onDisk();
  expect(() =>
    store.transaction(() => {
      store.removeFaceIndexEntities('faces', ['f1']);
      store.updateFaceIndexEntity('faces', 'f2', (row) => (row.score = 9));
      // In the transaction its own writes count.
      expect(ids()).toEqual(['f2', 'f3', 'f4', 'f5', 'f6']);
      throw new Error('undo');
    }),
  ).toThrow('undo');
  expect(inMemory()).toEqual(before);
  expect(onDisk()).toEqual(before);
});

test('changing a face that was read changes nothing until it is saved', () => {
  const [first] = loadIndex().faces;
  first.personId = 'nobody';
  delete first.qualityScore;
  expect(inMemory()).toEqual(onDisk());
});

test('a save only writes faces that changed', () => {
  other.run('CREATE TABLE touched (id TEXT)');
  for (const event of ['UPDATE', 'INSERT'])
    other.run(
      `CREATE TRIGGER touched_${event} BEFORE ${event} ON rollcall_index_faces BEGIN INSERT INTO touched VALUES (new.entry_key); END`,
    );
  try {
    const read = loadIndex();
    read.faces[0].personId = 'even';
    delete read.faces[2].qualityScore;
    read.faces.push(face(7));
    saveIndex(read);
    const touched = other.query('SELECT DISTINCT id FROM touched ORDER BY id').values().flat();
    expect(touched).toEqual(['f1', 'f3', 'f7']);
    expect(inMemory()).toEqual(onDisk());
    expect(onDisk()[0].personId).toBe('even');
    expect(onDisk()[2]).not.toHaveProperty('qualityScore');
  } finally {
    for (const event of ['UPDATE', 'INSERT']) other.run(`DROP TRIGGER touched_${event}`);
    other.run('DROP TABLE touched');
  }
});

test('a face that another process changed after it was read is written as it was read', () => {
  const read = loadIndex();
  other.run(
    `UPDATE rollcall_index_faces SET value = json_set(value, '$.personId', 'odd') WHERE entry_key = 'f2'`,
  );
  saveIndex(read);
  expect(onDisk()[1].personId).toBe('even');
});

test('a row that cannot be read fails the read, and nothing is written over it', () => {
  other.run(`UPDATE rollcall_index_faces SET value = '{broken' WHERE entry_key = 'f4'`);
  expect(() => store.set('face-index', index([face(1)]))).toThrow('Cannot read durable storage');
  expect(() => store.readSharedFaceIndex(['faces'])).toThrow('Cannot read durable storage');
  expect(other.query('SELECT count(*) n FROM rollcall_index_faces').get().n).toBe(6);
});
