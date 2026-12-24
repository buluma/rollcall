import { Database } from 'bun:sqlite';
import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-face-delete-'));
const root = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = root;
fs.mkdirSync(root);
const store = require('../lib/sqliteStore');
const indexer = require('../lib/faceIndexer');
const { loadIndex, saveIndex } = indexer._private;

// Counts the face and person rows each operation really writes.
const probe = new Database(path.join(data, 'rollcall.sqlite'));
probe.exec('CREATE TABLE test_writes (kind TEXT, entry_key TEXT)');
for (const field of ['faces', 'persons'])
  for (const [verb, row] of [
    ['UPDATE', 'NEW'],
    ['DELETE', 'OLD'],
    ['INSERT', 'NEW'],
  ])
    probe.exec(
      `CREATE TRIGGER test_${field}_${verb} AFTER ${verb} ON rollcall_index_${field} BEGIN INSERT INTO test_writes VALUES ('${verb} ${field}', ${row}.entry_key); END`,
    );
const writes = () =>
  probe
    .query('SELECT kind, entry_key FROM test_writes ORDER BY kind, entry_key')
    .all()
    .map((row) => `${row.kind} ${row.entry_key}`);

afterAll(() => {
  probe.close();
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const url = (name) => `/media-files/${name}`;
const crop = (id) => path.join(indexer.FACES_DIR, `${id}.jpg`);

function face(id, file, personId, axis, extra = {}) {
  const embedding = new Array(512).fill(0);
  embedding[axis] = 1;
  return {
    id,
    mediaUrl: url(file),
    personId,
    embedding,
    qualityScore: 1,
    cropUrl: `/api/media/face/${id}.jpg`,
    ...extra,
  };
}

function person(id, files, extra = {}) {
  return {
    id,
    name: id,
    mediaUrls: files.map(url),
    faceCount: files.length,
    centroid: null,
    jid: null,
    ...extra,
  };
}

beforeEach(() => {
  store.remove('face-index');
  const faces = [
    face('f1', 'a.jpg', 'ann', 0),
    face('f2', 'b.jpg', 'ann', 1, { qualityScore: 3 }),
    face('f3', 'b.jpg', 'bob', 2),
    face('f4', 'c.jpg', 'cat', 3),
    face('f5', 'd.jpg', 'cat', 4),
    face('f6', 'e.jpg', 'ann', 5),
  ];
  fs.mkdirSync(indexer.FACES_DIR, { recursive: true });
  for (const item of faces) {
    fs.writeFileSync(path.join(root, path.basename(item.mediaUrl)), 'media');
    fs.writeFileSync(crop(item.id), item.id);
  }
  for (const id of ['ann', 'bob', 'cat']) fs.writeFileSync(crop(id), 'cover');
  const files = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg'];
  saveIndex({
    faces,
    persons: [
      person('ann', ['a.jpg', 'b.jpg', 'e.jpg'], { pinnedCoverFaceId: 'f2' }),
      person('bob', ['b.jpg']),
      person('cat', ['c.jpg', 'd.jpg']),
    ],
    indexed: files.map((file) => crypto.createHash('sha1').update(file).digest('hex')),
    indexedUrls: files.map(url),
    favorites: [url('b.jpg'), url('c.jpg')],
    favoritePersons: ['cat'],
    lastIndexed: 1234,
  });
  probe.exec('DELETE FROM test_writes');
});

test('deleting a file writes only its faces and the people in it', () => {
  const result = indexer.deleteMediaFiles([url('b.jpg'), '/etc/passwd']);
  expect(result).toEqual({
    ok: true,
    deleted: 1,
    total: 2,
    results: [
      { url: url('b.jpg'), ok: true, rel: 'b.jpg' },
      { url: '/etc/passwd', ok: false, status: 400, error: 'invalid media url' },
    ],
  });
  expect(writes()).toEqual([
    'DELETE faces f2',
    'DELETE faces f3',
    'DELETE persons bob',
    'UPDATE persons ann',
  ]);

  const index = loadIndex();
  expect(index.faces.map((item) => item.id)).toEqual(['f1', 'f4', 'f5', 'f6']);
  expect(index.persons.map((item) => item.id)).toEqual(['ann', 'cat']);
  expect(index.persons[0]).toMatchObject({
    mediaUrls: [url('a.jpg'), url('e.jpg')],
    faceCount: 2,
    pinnedCoverFaceId: null,
    faceUrl: '/api/media/face/ann.jpg',
  });
  expect(Array.from(index.persons[0].centroid).flatMap((n, i) => (n ? [i] : []))).toEqual([0, 5]);
  expect(index.indexedUrls).toEqual(['a.jpg', 'c.jpg', 'd.jpg', 'e.jpg'].map(url));
  expect(index.indexed).toHaveLength(4);
  expect(index.favorites).toEqual([url('c.jpg')]);
  expect(index.favoritePersons).toEqual(['cat']);
  expect(index.lastIndexed).toBe(1234);

  for (const gone of [path.join(root, 'b.jpg'), crop('f2'), crop('f3'), crop('bob')])
    expect(fs.existsSync(gone)).toBe(false);
  expect(fs.readFileSync(crop('ann'), 'utf8')).toBe('f1');
  expect(fs.existsSync(crop('f4'))).toBe(true);
});

test('deleting a file without faces leaves every face and person row alone', () => {
  fs.writeFileSync(path.join(root, 'plain.jpg'), 'media');
  expect(indexer.deleteMediaFile(url('plain.jpg'))).toEqual({ ok: true, rel: 'plain.jpg' });
  expect(writes()).toEqual([]);
  expect(fs.existsSync(path.join(root, 'plain.jpg'))).toBe(false);
});

test('a crop file another face still uses is kept', () => {
  const index = loadIndex();
  index.faces.find((item) => item.id === 'f1').cropUrl = '/api/media/face/shared.jpg';
  index.faces.find((item) => item.id === 'f5').cropUrl = '/api/media/face/shared.jpg';
  saveIndex(index);
  fs.writeFileSync(crop('shared'), 'shared');
  indexer.deleteMediaFile(url('a.jpg'));
  expect(fs.existsSync(crop('shared'))).toBe(true);
  indexer.deleteMediaFile(url('d.jpg'));
  expect(fs.existsSync(crop('shared'))).toBe(false);
  expect(loadIndex().faces.map((item) => item.id)).toEqual(['f2', 'f3', 'f4', 'f6']);
});

test('rejecting a face writes only that face and its person', () => {
  expect(indexer.rejectFace('f2')).toBe(true);
  expect(writes()).toEqual(['DELETE faces f2', 'UPDATE persons ann']);
  let index = loadIndex();
  expect(index.faces.map((item) => item.id)).toEqual(['f1', 'f3', 'f4', 'f5', 'f6']);
  expect(index.persons.map((item) => item.id)).toEqual(['ann', 'bob', 'cat']);
  expect(index.persons[0]).toMatchObject({
    mediaUrls: [url('a.jpg'), url('e.jpg')],
    faceCount: 2,
    pinnedCoverFaceId: null,
  });
  // The file stays in the library and is not scanned again.
  expect(index.indexedUrls).toContain(url('b.jpg'));
  expect(index.favorites).toEqual([url('b.jpg'), url('c.jpg')]);
  expect(fs.existsSync(path.join(root, 'b.jpg'))).toBe(true);
  expect(fs.existsSync(crop('f2'))).toBe(false);

  // A person's last face takes the person with it.
  expect(indexer.rejectFace('f3')).toBe(true);
  index = loadIndex();
  expect(index.persons.map((item) => item.id)).toEqual(['ann', 'cat']);
  expect(fs.existsSync(crop('bob'))).toBe(false);
  expect(indexer.rejectFace('f3')).toBe(false);
});

test('rejecting a face that belongs to nobody removes just that face', () => {
  const index = loadIndex();
  index.faces.push(face('f8', 'e.jpg', null, 8));
  saveIndex(index);
  probe.exec('DELETE FROM test_writes');
  expect(indexer.rejectFace('f8')).toBe(true);
  expect(writes()).toEqual(['DELETE faces f8']);
});

test('deleting a file and rejecting a face never load the whole index', () => {
  const get = spyOn(store, 'get');
  try {
    expect(indexer.deleteMediaFile(url('b.jpg')).ok).toBe(true);
    expect(indexer.rejectFace('f4')).toBe(true);
    expect(get.mock.calls.filter(([namespace]) => namespace === 'face-index')).toEqual([]);
  } finally {
    get.mockRestore();
  }
});

test('a full save keeps the position of rows that are still in order', () => {
  const index = loadIndex();
  index.faces = index.faces.filter((item) => item.id !== 'f1');
  index.faces.push(face('f7', 'e.jpg', 'ann', 6));
  saveIndex(index);
  expect(writes()).toEqual(['DELETE faces f1', 'INSERT faces f7']);
  expect(loadIndex().faces.map((item) => item.id)).toEqual(['f2', 'f3', 'f4', 'f5', 'f6', 'f7']);
});

test('a full save that reorders or inserts between rows still reads back in order', () => {
  for (const order of [
    ['f6', 'f1', 'f2', 'f3', 'f4', 'f5'],
    ['f6', 'f1', 'f9', 'f2', 'f3'],
    ['f3', 'f6'],
  ]) {
    const index = loadIndex();
    const known = new Map(index.faces.map((item) => [item.id, item]));
    index.faces = order.map((id) => known.get(id) || face(id, 'e.jpg', 'ann', 7));
    saveIndex(index);
    expect(loadIndex().faces.map((item) => item.id)).toEqual(order);
    const ordinals = probe.query('SELECT ordinal FROM rollcall_index_faces').values().flat();
    expect(new Set(ordinals).size).toBe(order.length);
  }
});
