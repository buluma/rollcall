import { afterAll, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

// Who has a face in the same photos and videos (RC-164).

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-together-'));
const root = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = root;
fs.mkdirSync(root);
const store = require('../lib/sqliteStore');
const indexer = require('../lib/faceIndexer');
const { faceVector } = require('../tests/helpers/faceVector');

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const url = (file) => `/media-files/${file}.jpg`;
// Who has a face in which file; a name may be there twice, as in two frames.
const files = {
  both1: ['ann', 'bob', 'ann', 'bob'],
  both2: ['ann', 'bob'],
  three: ['ann', 'bob', 'cat'],
  alone: ['ann'],
  other: ['bob', 'cat'],
};

beforeEach(() => {
  store.remove('face-index');
  store.remove('face-corrections');
  const faces = Object.entries(files).flatMap(([file, people]) =>
    people.map((personId, i) => ({
      id: `${file}-${i}`,
      personId,
      mediaUrl: url(file),
      frameSec: i,
      x: i * 20,
      y: 0,
      w: 10,
      h: 10,
      score: 0.9,
      qualityScore: 0.9,
      cropUrl: `/api/media/face/${file}-${i}.jpg`,
      embedding: faceVector(10 * personId.charCodeAt(0)),
    })),
  );
  for (const file of Object.keys(files)) fs.writeFileSync(path.join(root, `${file}.jpg`), file);
  const mediaOf = (id) => [
    ...new Set(faces.filter((face) => face.personId === id).map((face) => face.mediaUrl)),
  ];
  store.set('face-index', {
    version: 2,
    model: 'buffalo_l',
    dim: 512,
    indexed: [],
    indexedUrls: Object.keys(files).map(url),
    faces,
    persons: ['ann', 'bob', 'cat', 'dan'].map((id) => ({
      id,
      name: id,
      nameSource: 'custom',
      centroid: faceVector(10 * id.charCodeAt(0)),
      faceCount: faces.filter((face) => face.personId === id).length,
      // Dan was added to a file by hand, without a face in it.
      mediaUrls: id === 'dan' ? [url('both1')] : mediaOf(id),
      ...(id === 'dan' && { linkedMediaUrls: [url('both1')] }),
    })),
  });
});

const seenWith = (id) =>
  Object.fromEntries([...indexer.getSeenTogether(id)].map(([other, urls]) => [other, urls.sort()]));

test('counts each file once, however many frames show both', () => {
  expect(seenWith('ann')).toEqual({
    bob: ['both1', 'both2', 'three'].map(url),
    cat: [url('three')],
  });
  expect(seenWith('cat')).toEqual({ ann: [url('three')], bob: ['other', 'three'].map(url) });
});

test('leaves out files added by hand, and people nobody is seen with', () => {
  expect(seenWith('dan')).toEqual({});
  expect(Object.keys(seenWith('ann'))).not.toContain('dan');
  expect(seenWith('nobody')).toEqual({});
});

test('follows moved and rejected faces, merges and deleted files', () => {
  indexer.reassignFace('three-1', 'dan');
  expect(seenWith('ann')).toEqual({
    bob: ['both1', 'both2'].map(url),
    cat: [url('three')],
    dan: [url('three')],
  });
  // One of Bob's two faces in the file is still there after the first.
  indexer.rejectFace('both1-1');
  expect(seenWith('ann').bob).toEqual(['both1', 'both2'].map(url));
  indexer.rejectFace('both1-3');
  expect(seenWith('ann').bob).toEqual([url('both2')]);
  indexer.mergePerson('cat', 'bob');
  expect(seenWith('ann').bob).toEqual(['both2', 'three'].map(url));
  // Two entries for one person are never seen together once they are one.
  expect(Object.keys(seenWith('bob')).sort()).toEqual(['ann', 'dan']);
  expect(indexer.deleteMediaFiles([url('both2')]).ok).toBe(true);
  expect(seenWith('ann').bob).toEqual([url('three')]);
});

test('knows nothing from an index of an older version', () => {
  store.patchFaceIndex({ version: 1 });
  expect(seenWith('ann')).toEqual({});
});
