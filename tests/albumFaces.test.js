'use strict';

// getAlbumFaces() runs on every tag list and on every video-frame thumbnail,
// so it must return face boxes without reading and parsing every embedding.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('bun:sqlite');

describe('getAlbumFaces', () => {
  let dataDir;
  let origEnv;
  let faceIndexer;
  let store;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-album-faces-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
    faceIndexer = require('../lib/faceIndexer');
    store = require('../lib/sqliteStore');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    store.close();
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  const box = { x: 10.123456789012344, y: 20, w: 80, h: 90.5, score: 0.8999999761581421 };
  const face = (id, mediaUrl, extra) => ({
    id,
    mediaUrl,
    ...box,
    embedding: new Float32Array(512).fill(0.1),
    ...extra,
  });

  function save(faces) {
    faceIndexer._private.saveIndex({ faces, persons: [], indexed: [], indexedUrls: [] });
  }

  // The album list and thumbnail names depend on the exact stored numbers.
  test('groups exact boxes by file, in index order, without reading face rows', () => {
    save([
      face('f1', '/media-files/z.mp4', { frameSec: 3.3333333333333335, qualityScore: 0.7 }),
      face('f2', '/media-files/a%20b.jpg'),
      face('f3', '/media-files/z.mp4', { frameSec: 0, qualityScore: 0 }),
    ]);
    const read = jest.spyOn(store, 'readFaceIndex');

    const faces = faceIndexer.getAlbumFaces();

    expect(JSON.stringify(faces)).toBe(
      JSON.stringify({
        '/media-files/z.mp4': [
          { ...box, qualityScore: 0.7, frameSec: 3.3333333333333335 },
          { ...box, qualityScore: 0, frameSec: 0 },
        ],
        '/media-files/a%20b.jpg': [{ ...box, frameSec: null }],
      }),
    );
    expect(read.mock.calls.some(([fields]) => fields.includes('faces'))).toBe(false);
  });

  test('leaves out faces the index loader also rejects', () => {
    save([
      face('f1', '/other/skipped.jpg'),
      face('f2', '/media-files/../escape.jpg'),
      face('f3', '/media-files/short.jpg', { embedding: new Float32Array(3) }),
      face('f4', '/media-files/none.jpg', { embedding: undefined }),
      face('f5', '/media-files/kept.jpg'),
    ]);
    expect(Object.keys(faceIndexer.getAlbumFaces())).toEqual(['/media-files/kept.jpg']);
  });

  test('follows changes to the index', () => {
    save([face('f1', '/media-files/a.jpg'), face('f2', '/media-files/b.jpg')]);
    faceIndexer.getAlbumFaces();
    store.updateFaceIndexEntity('faces', 'f1', (entry) => {
      entry.x = 55;
    });
    store.removeFacesOfMedia(['/media-files/b.jpg']);
    const faces = faceIndexer.getAlbumFaces();
    expect(Object.keys(faces)).toEqual(['/media-files/a.jpg']);
    expect(faces['/media-files/a.jpg'][0].x).toBe(55);
  });

  test('is empty for a new library and for an index that needs a rebuild', () => {
    expect(Object.keys(faceIndexer.getAlbumFaces())).toEqual([]);
    save([face('f1', '/media-files/a.jpg')]);
    store.patchFaceIndex({ version: -1 });
    expect(Object.keys(faceIndexer.getAlbumFaces())).toEqual([]);
  });

  test('reads boxes from an index, not from the stored rows', () => {
    const db = new Database(path.join(dataDir, 'rollcall.sqlite'), { readonly: true });
    const { sql } = db
      .query("SELECT sql FROM sqlite_master WHERE name = 'rollcall_faces_boxes'")
      .get();
    const columns = sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'));
    const plan = db
      .query(`EXPLAIN QUERY PLAN SELECT ${columns} FROM rollcall_index_faces ORDER BY ordinal`)
      .all();
    db.close();
    expect(plan.map((step) => step.detail).join()).toContain(
      'USING COVERING INDEX rollcall_faces_boxes',
    );
  });

  test('still reports a corrupt face row as a storage failure', () => {
    save([face('f1', '/media-files/a.jpg')]);
    const other = new Database(path.join(dataDir, 'rollcall.sqlite'));
    other.exec("UPDATE rollcall_index_faces SET value = '{broken'");
    other.close();
    expect(() => faceIndexer.getAlbumFaces()).toThrow('Cannot read durable storage');
  });
});
