import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-face-limit-'));
const root = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = root;
process.env.ROLLCALL_MAX_FACES_PER_PERSON = '10';
fs.mkdirSync(root);
const sharp = require('sharp');
const store = require('../lib/sqliteStore');
const sidecar = require('../lib/faceSidecarClient');
const indexer = require('../lib/faceIndexer');
const { chooseFaces } = require('../lib/faceLimit');
const { THUMBS_DIR } = require('../lib/mediaMeta');
const { thumbFilename } = require('../lib/thumbnailer');
const { loadIndex, saveIndex } = indexer._private;

const ACCOUNT = '@ann';
const OWN = 0;
const FRIEND = 1;
const url = (name) => `/media-files/${name}`;
const crop = (id) => path.join(indexer.FACES_DIR, `${id}.jpg`);
// The same axis is the same person; a little of a second one keeps faces apart.
const vector = (axis, n = 0) => {
  const embedding = new Array(512).fill(0);
  embedding[axis] = 1;
  embedding[10 + (n % 400)] = 0.1;
  return embedding;
};
const image = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#888' } })
  .jpeg()
  .toBuffer();

let detections;
spyOn(sidecar, 'health').mockImplementation(async () => ({ ok: true }));
spyOn(sidecar, 'detectFaces').mockImplementation(async () => ({
  ok: true,
  faces: detections.shift() || [],
}));
const clusterFaces = spyOn(sidecar, 'clusterFaces').mockImplementation(async (faces) => ({
  ok: true,
  noise: [],
  clusters: [...Map.groupBy(faces.keys(), (i) => faces[i].embedding.indexOf(1)).values()].map(
    (memberIdxs) => ({
      memberIdxs,
      centroid: faces[memberIdxs[0]].embedding,
      faceCount: memberIdxs.length,
    }),
  ),
}));

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

let made = 0;
const detected = (axis, score = 0.9) => ({
  x: 5,
  y: 5,
  w: 20,
  h: 20,
  score,
  embedding: vector(axis, made++),
});
const scan = (files) =>
  indexer.buildIndex(
    files.map((name) => ({ url: url(name), type: 'image', sourceHandle: ACCOUNT })),
  );
const ann = () => indexer.getPersons().find((person) => person.name === ACCOUNT);
const facesOf = (id) => loadIndex().faces.filter((face) => face.personId === id);
const names = (count, prefix = 'f') =>
  Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, '0')}.jpg`);

beforeEach(() => {
  for (const namespace of ['face-index', 'vault', 'face-corrections']) store.remove(namespace);
  detections = [];
  for (const dir of [root, indexer.FACES_DIR]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
});

/** Scans files with one face of the account each, and the given extra ones. */
async function scanFiles(files, extra = {}) {
  for (const name of files) fs.writeFileSync(path.join(root, name), image);
  detections = files.map((name) => [detected(OWN), ...(extra[name] || [])]);
  expect(await scan(files)).toMatchObject({ ok: true });
}

describe('chooseFaces', () => {
  const face = (id, mediaUrl, qualityScore, more) => ({ id, mediaUrl, qualityScore, ...more });
  const ids = (kept) => [...kept].map(({ id }) => id).sort();
  const own = Array.from({ length: 30 }, (_, i) => face(`o${i}`, `f${i}`, 0.9 - i / 100));

  test('keeps the clearest face of each file before a second one', () => {
    const main = [face('a1', 'a', 0.9), face('a2', 'a', 0.8), face('b1', 'b', 0.3)];
    expect(ids(chooseFaces({ main, others: [], rest: [] }, { limit: 2 }))).toEqual(['a1', 'b1']);
  });

  test('keeps the cover and what was moved by hand, whatever their quality', () => {
    const main = [
      ...own,
      face('cover', 'x', 0.1),
      face('moved', 'y', 0.1, { pinnedPersonId: 'p' }),
    ];
    const kept = chooseFaces({ main, others: [], rest: [] }, { limit: 5, coverId: 'cover' });
    expect(kept.size).toBe(5);
    expect(ids(kept)).toEqual(['cover', 'moved', 'o0', 'o1', 'o2']);
  });

  test('leaves a fifth of the places to people seen in several files', () => {
    const look = (name, files) => files.map((file, i) => face(`${name}${i}`, file, 0.2));
    const friend = look('friend', ['f1', 'f2', 'f3', 'f4', 'f5']);
    const cousin = look('cousin', ['f6', 'f7']);
    const stranger = look('stranger', ['f8', 'f8', 'f8']);
    const others = [friend, stranger, cousin];
    const kept = chooseFaces({ main: own, others, rest: [] }, { limit: 25 });
    expect(kept.size).toBe(25);
    const count = (name) => ids(kept).filter((id) => id.startsWith(name)).length;
    // Two each first, then one more for the larger one; seen in one file is not enough.
    expect([count('friend'), count('cousin'), count('stranger')]).toEqual([3, 2, 0]);
  });

  test('fills places that nobody else needs with the own faces', () => {
    expect(chooseFaces({ main: own, others: [], rest: [] }, { limit: 20 }).size).toBe(20);
    expect(chooseFaces({ main: own.slice(0, 1), others: [], rest: [] }, { limit: 1 }).size).toBe(1);
  });
});

describe('a scan', () => {
  test('keeps to the limit, and every file with its person', async () => {
    const files = names(16);
    await scanFiles(files);
    const person = ann();
    expect(facesOf(person.id)).toHaveLength(10);
    expect(person.mediaUrls.sort()).toEqual(files.map(url));
    // The total is how many were found.
    expect(person.count).toBe(16);
    expect(indexer.getFaceCoverage().detected.sort()).toEqual(files.map(url));
    // The crops went with their faces; the cover is a file of its own.
    expect(fs.readdirSync(indexer.FACES_DIR).sort()).toEqual(
      [...facesOf(person.id).map(({ id }) => `${id}.jpg`), `${person.id}.jpg`].sort(),
    );
  });

  test('later ones neither bring faces back nor lose files', async () => {
    const files = names(16);
    await scanFiles(files);
    const { id } = ann();
    for (let round = 0; round < 3; round++) {
      await scanFiles(names(4, `r${round}-`));
      expect(ann().id).toBe(id);
      expect(facesOf(id)).toHaveLength(10);
      expect(ann().mediaUrls).toHaveLength(16 + 4 * (round + 1));
      expect(ann().count).toBe(16 + 4 * (round + 1));
    }
    expect(indexer.getFaceCoverage().detected).toHaveLength(28);
    // A scan of everything again finds nothing new to do.
    detections = [];
    expect(await scan(files)).toMatchObject({ ok: true, indexed: 0 });
    expect(ann().count).toBe(28);
  });

  test('leaves people below the limit alone', async () => {
    await scanFiles(names(10));
    expect(facesOf(ann().id)).toHaveLength(10);
    const [stored] = loadIndex(['persons']).persons;
    expect(stored).not.toHaveProperty('droppedFaces');
    expect(stored).not.toHaveProperty('droppedFaceUrls');
  });

  test('someone who keeps turning up can still be split off', async () => {
    const files = names(30);
    const friend = () => [detected(FRIEND, 0.5)];
    await scanFiles(files, { 'f03.jpg': friend(), 'f09.jpg': friend(), 'f21.jpg': friend() });
    for (let round = 0; round < 3; round++) await scanFiles(names(10, `r${round}-`));
    const { id } = ann();
    expect(facesOf(id)).toHaveLength(10);
    const [look] = indexer.getSplitSuggestions(id).looks;
    expect(look).toMatchObject({ maybeSame: false, files: 2 });
    const moved = indexer.splitPerson(
      id,
      look.faces.map((face) => face.id),
      { name: 'Friend' },
    );
    expect(moved.ok).toBe(true);
    await scanFiles(names(5, 'later-'));
    expect(indexer.getPersons().find(({ name }) => name === 'Friend').mediaUrls).toHaveLength(2);
    expect(ann().mediaUrls).toHaveLength(65);
  });

  test('the face behind the cover stays, also one that was picked by hand', async () => {
    await scanFiles(names(10));
    const { id } = ann();
    const cover = () => fs.readFileSync(crop(id));
    // Crops of their own, so that the cover can be told from them.
    for (const [i, face] of facesOf(id).entries()) fs.writeFileSync(crop(face.id), `crop ${i}`);
    const picked = facesOf(id).at(-1);
    store.updateFaceIndexEntity('faces', picked.id, (face) => (face.qualityScore = 0.01));
    expect(indexer.setFaceCover(picked.id)).toMatchObject({ ok: true, cover: true });
    await scanFiles(names(8, 'more-'));
    expect(facesOf(id).map((face) => face.id)).toContain(picked.id);
    expect(cover()).toEqual(fs.readFileSync(crop(picked.id)));
  });

  test('deleting a file forgets it, also when its face was dropped', async () => {
    await scanFiles(names(16));
    const { id, mediaUrls } = ann();
    const shown = new Set(facesOf(id).map(({ mediaUrl }) => mediaUrl));
    const gone = mediaUrls.find((item) => !shown.has(item));
    expect(indexer.deleteMediaFile(gone)).toMatchObject({ ok: true });
    expect(ann().mediaUrls).not.toContain(gone);
    expect(indexer.getFaceCoverage().detected).not.toContain(gone);
    expect(indexer.getFaceCoverage().detected).toHaveLength(15);
  });

  test('a merge keeps the files and totals of both, and the next scan the limit', async () => {
    await scanFiles(names(16));
    const { id } = ann();
    const index = loadIndex();
    fs.writeFileSync(path.join(root, 'bob.jpg'), image);
    saveIndex({
      ...index,
      faces: [
        ...index.faces,
        {
          id: 'bob-face',
          mediaUrl: url('bob.jpg'),
          personId: 'bob',
          embedding: vector(FRIEND),
          qualityScore: 1,
        },
      ],
      persons: [
        ...index.persons,
        {
          id: 'bob',
          name: 'Bob',
          nameSource: 'custom',
          mediaUrls: [url('bob.jpg')],
          faceCount: 1,
          centroid: vector(FRIEND),
        },
      ],
    });
    expect(indexer.mergePerson(id, 'bob')).toBe(true);
    const bob = () => indexer.getPersons().find((person) => person.id === 'bob');
    expect(bob()).toMatchObject({ count: 17 });
    expect(bob().mediaUrls).toHaveLength(17);
    await scanFiles(names(3, 'more-'));
    expect(facesOf('bob')).toHaveLength(10);
    expect(bob().mediaUrls).toHaveLength(20);
    expect(indexer.getFaceCoverage().detected).toHaveLength(20);
  });
});

describe('limiting an index that grew without one', () => {
  // Saved as such an index is: every face, and no record of dropped ones.
  async function grow(count) {
    await scanFiles(names(10));
    const index = loadIndex();
    const [person] = index.persons;
    for (const name of names(count - 10, 'old-')) {
      fs.writeFileSync(path.join(root, name), image);
      const id = `face_${name.slice(0, -4)}`;
      fs.writeFileSync(crop(id), id);
      index.faces.push({
        ...index.faces[0],
        id,
        mediaUrl: url(name),
        cropUrl: `/api/media/face/${id}.jpg`,
        embedding: vector(OWN, made++),
      });
      person.mediaUrls.push(url(name));
      index.indexedUrls.push(url(name));
    }
    person.faceCount = count;
    saveIndex(index);
    return person.id;
  }

  const run = (...args) =>
    spawnSync(process.execPath, ['scripts/limit-faces.js', ...args], {
      cwd: path.join(import.meta.dir, '..'),
      env: { ...process.env, ROLLCALL_MAX_FACES_PER_PERSON: '' },
      encoding: 'utf8',
    });

  test('a dry run only counts, and applying it removes just that', async () => {
    const id = await grow(25);
    const state = () => JSON.stringify([loadIndex(), fs.readdirSync(indexer.FACES_DIR).sort()]);
    const before = state();
    const cover = fs.readFileSync(crop(id));
    const counts = ann();
    const dry = run('--limit', '10');
    expect(dry.stderr).toBe('');
    expect(dry.stdout).toContain(`${ACCOUNT}: 25 faces, 15 go, 15 file(s) keep no face`);
    expect(dry.stdout).toContain('Would remove 15 of 25 faces of 1 people');
    expect(state()).toBe(before);

    const applied = run('--limit', '10', '--apply');
    expect([applied.status, applied.stderr]).toEqual([0, '']);
    expect(facesOf(id)).toHaveLength(10);
    expect(ann()).toMatchObject({ count: 25, faceUrl: counts.faceUrl });
    expect(ann().mediaUrls.sort()).toEqual(counts.mediaUrls.sort());
    expect(indexer.getFaceCoverage().detected).toHaveLength(25);
    expect(fs.readFileSync(crop(id))).toEqual(cover);
    expect(fs.readdirSync(indexer.FACES_DIR)).toHaveLength(11);

    expect(run('--limit', '10', '--apply').stdout).toContain('Removed 0 of 0 faces');
    // The next scan goes on from there, without comparing the dropped faces.
    clusterFaces.mockClear();
    await scanFiles(names(2, 'more-'));
    expect(ann()).toMatchObject({ id, count: 27 });
    expect(Math.max(...clusterFaces.mock.calls.map(([faces]) => faces.length))).toBe(12);
  });

  // While the Vault is locked, only faces in the index say that such a thumbnail
  // shows one of its videos.
  test.each([
    ['the script', (id) => indexer.limitPersonFaces(id, 10)],
    ['a scan', () => scanFiles(['new.jpg'])],
  ])('%s also removes the frames of dropped faces in videos', async (_, limit) => {
    const id = await grow(25);
    const index = loadIndex();
    const thumb = ({ frameSec, mediaUrl }) =>
      path.join(
        THUMBS_DIR,
        thumbFilename(`album-frame:${frameSec}:${decodeURIComponent(mediaUrl.slice(13))}`),
      );
    fs.mkdirSync(THUMBS_DIR, { recursive: true });
    for (const [i, face] of index.faces.entries()) {
      const name = `clip é ${i}.mp4`;
      fs.writeFileSync(path.join(root, name), image);
      face.mediaUrl = url(encodeURIComponent(name));
      face.frameSec = i + 0.5;
      fs.writeFileSync(thumb(face), image);
    }
    index.persons[0].mediaUrls = index.faces.map(({ mediaUrl }) => mediaUrl);
    index.indexedUrls = [...index.persons[0].mediaUrls];
    saveIndex(index);
    indexer.limitPersonFaces(id, 10, { dryRun: true });
    expect(index.faces.every((face) => fs.existsSync(thumb(face)))).toBe(true);

    await limit(id);
    const kept = new Set(facesOf(id).map((face) => face.id));
    expect(kept.size).toBe(10);
    for (const face of index.faces) expect(fs.existsSync(thumb(face))).toBe(kept.has(face.id));
  });

  test('asks for a limit', () => {
    for (const args of [[], ['--limit', '0'], ['--limit', 'many']]) {
      const result = run(...args);
      expect([result.status, result.stdout]).toEqual([1, '']);
      expect(result.stderr).toContain('Give a --limit of 1 or more');
    }
  });

  test('stops when the faces change meanwhile', async () => {
    const id = await grow(25);
    const transaction = store.transaction;
    const spy = spyOn(store, 'transaction').mockImplementationOnce((callback) => {
      store.removeFaceIndexEntity('faces', facesOf(id)[0].id);
      return transaction(callback);
    });
    expect(() => indexer.limitPersonFaces(id, 10)).toThrow('changed meanwhile');
    spy.mockRestore();
    expect(facesOf(id)).toHaveLength(24);
    expect(indexer.limitPersonFaces('nobody', 10)).toBeNull();
  });
});
