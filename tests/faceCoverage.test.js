'use strict';

// getFaceCoverage() runs on several Library requests, so it must list face
// media URLs without reading and parsing every stored embedding.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('bun:sqlite');

describe('getFaceCoverage', () => {
  let dataDir;
  let origEnv;
  let faceIndexer;
  let store;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-coverage-'));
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

  const face = (id, mediaUrl) => ({ id, mediaUrl, embedding: new Float32Array(512).fill(0.1) });

  function save(faces, indexedUrls) {
    faceIndexer._private.saveIndex({ faces, persons: [], indexed: [], indexedUrls });
  }

  test('lists each detected file once, in index order, without reading face rows', () => {
    save(
      [
        face('f1', '/media-files/z.jpg'),
        face('f2', '/media-files/a.jpg'),
        face('f3', '/media-files/z.jpg'),
        face('f4', '/other/skipped.jpg'),
      ],
      ['/media-files/z.jpg', '/media-files/a.jpg', '/media-files/none.jpg'],
    );
    const read = jest.spyOn(store, 'readFaceIndex');

    expect(faceIndexer.getFaceCoverage()).toEqual({
      indexed: ['/media-files/z.jpg', '/media-files/a.jpg', '/media-files/none.jpg'],
      detected: ['/media-files/z.jpg', '/media-files/a.jpg'],
    });
    expect(read.mock.calls.some(([fields]) => fields.includes('faces'))).toBe(false);
  });

  test('is empty for a new library and for an index that needs a rebuild', () => {
    expect(faceIndexer.getFaceCoverage()).toEqual({ indexed: [], detected: [] });
    save([face('f1', '/media-files/a.jpg')], ['/media-files/a.jpg']);
    store.patchFaceIndex({ version: -1 });
    expect(faceIndexer.getFaceCoverage()).toEqual({ indexed: [], detected: [] });
  });

  test('still reports a corrupt face row as a storage failure', () => {
    save([face('f1', '/media-files/a.jpg')], ['/media-files/a.jpg']);
    const other = new Database(path.join(dataDir, 'rollcall.sqlite'));
    other.exec("UPDATE rollcall_index_faces SET value = '{broken'");
    other.close();
    expect(() => faceIndexer.getFaceCoverage()).toThrow('Cannot read durable storage');
  });
});
