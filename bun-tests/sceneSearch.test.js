/* global Buffer, URLSearchParams, setImmediate */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-scene-search-'));
const savedDataDir = process.env.ROLLCALL_DATA_DIR;
process.env.ROLLCALL_DATA_DIR = path.join(root, 'data');
const auth = require('../lib/auth');
const vaultStore = require('../lib/vaultStore');
const { createBunRouter, staticDirectory } = require('../lib/bunRouter');
const { createClipIndex, encodeVector, MIN_MARGIN_OVER_MEDIAN } = require('../lib/clipIndex');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS } = require('../lib/mediaScanner');
const { createSceneIndex, NAMESPACE, SCENE_HANDICAP } = require('../lib/sceneIndex');

const media = path.join(root, 'media');
const SECRET = 'scene-search-secret';
const MEDIAN = 0.2;

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
  else process.env.ROLLCALL_DATA_DIR = savedDataDir;
  fs.rmSync(root, { recursive: true, force: true });
});

// The query is the first axis, so a vector's first number is its score.
const QUERY = Float32Array.from({ length: 512 }, (_, i) => (i ? 0 : 1));
const scoring = (score) =>
  Float32Array.from({ length: 512 }, (_, i) =>
    i === 0 ? score : i === 1 ? Math.sqrt(1 - score ** 2) : 0,
  );

const clone = (value) => JSON.parse(JSON.stringify(value));
function memoryStore() {
  const rows = new Map();
  return {
    set: (ns, value, key) => rows.set(`${ns}/${key}`, clone(value)),
    get: (ns, key) => rows.get(`${ns}/${key}`),
    remove: (ns, key) => rows.delete(`${ns}/${key}`),
    listAll: (ns) => [...rows].filter(([k]) => k.startsWith(`${ns}/`)).map(([, v]) => clone(v)),
  };
}

const urlOf = (name) => `/media-files/${name}`;
const fileOf = (url) => path.join(media, url.slice('/media-files/'.length));

let store;
let files;
let thumbnailScores;
let clip;
let scenes;
let pickFrames;

function addFile(name, thumbnailScore, extra = {}) {
  const file = {
    url: urlOf(name),
    type: name.endsWith('.mp4') ? 'video' : 'image',
    ...(name.endsWith('.mp4') ? { duration: 90 } : {}),
    ...extra,
  };
  fs.writeFileSync(fileOf(file.url), name);
  thumbnailScores[name] = thumbnailScore;
  files.push(file);
  return file;
}

// Stores scenes given as [time, score], as a finished round would have.
function addScenes({ url }, ...pictures) {
  const { mtimeMs, size } = fs.statSync(fileOf(url));
  const frames = pictures.map(([t, score]) => ({ t, v: encodeVector(scoring(score)) }));
  store.set(NAMESPACE, { version: 1, url, mtimeMs, size, frames }, url);
}

// Both indexes as after a restart.
function start({ keepVectors = true } = {}) {
  clip = createClipIndex({
    store,
    resolvePath: fileOf,
    thumbPath: async (absPath) => {
      const thumb = path.join(root, 'thumb');
      fs.writeFileSync(thumb, path.basename(absPath));
      return thumb;
    },
    sidecar: {
      embedImage: async (name) => ({ ok: true, embedding: scoring(thumbnailScores[name]) }),
      embedText: async () => ({ ok: true, embedding: QUERY }),
    },
  });
  scenes = createSceneIndex({
    store,
    resolvePath: fileOf,
    keepVectors,
    thumbnailVectorFor: clip.vectorFor,
    isThumbnailFresh: clip.isFresh,
    pickFrames,
    sidecar: {
      health: async () => ({ ok: true }),
      embedImage: async (image) => ({ ok: true, embedding: scoring(image[0] / 100) }),
    },
  });
}

async function search(list = files, options = { withScenes: scenes.withScenes }) {
  const { ok, results, ...rest } = await clip.search('x', list, options);
  expect(ok).toBe(true);
  return {
    ...rest,
    results: results.map(({ file, score, t }) => ({
      name: file.url.slice('/media-files/'.length),
      score: Number(score.toFixed(4)),
      ...(t === undefined ? {} : { t }),
    })),
  };
}
const thumbnailsOnly = (list) => search(list, {});

beforeEach(async () => {
  fs.rmSync(media, { recursive: true, force: true });
  fs.mkdirSync(media, { recursive: true });
  store = memoryStore();
  files = [];
  thumbnailScores = {};
  pickFrames = mock(async () => []);
  // Unrelated files, which set the median.
  for (let i = 0; i < 9; i++) addFile(`other${i}.jpg`, MEDIAN);
  start();
});

const embed = () => clip.backfill(files, { pauseMs: 0 });

describe('scoring', () => {
  test('a picture that beats the thumbnail by more than the handicap wins, with its time', async () => {
    const video = addFile('long.mp4', 0.21);
    addFile('photo.jpg', 0.28);
    addScenes(video, [12.5, 0.27], [70.25, 0.3], [80, 0.25]);
    await embed();
    expect(await search()).toEqual({
      results: [
        { name: 'long.mp4', score: 0.29, t: 70.25 },
        { name: 'photo.jpg', score: 0.28 },
      ],
      median: expect.closeTo(MEDIAN, 5),
      considered: 11,
    });
    expect((await thumbnailsOnly()).results).toEqual([{ name: 'photo.jpg', score: 0.28 }]);
  });

  test('a picture that is better by less than the handicap loses', async () => {
    const video = addFile('long.mp4', 0.28);
    addScenes(video, [30, 0.28 + SCENE_HANDICAP - 0.001]);
    await embed();
    expect((await search()).results).toEqual([{ name: 'long.mp4', score: 0.28 }]);
  });

  test('the handicap also counts against the margin over the median', async () => {
    const cutoff = MEDIAN + MIN_MARGIN_OVER_MEDIAN;
    addScenes(addFile('under.mp4', 0.1), [5, cutoff + SCENE_HANDICAP - 0.001]);
    addScenes(addFile('over.mp4', 0.1), [5, cutoff + SCENE_HANDICAP + 0.001]);
    await embed();
    expect((await search()).results.map(({ name }) => name)).toEqual(['over.mp4']);
  });

  test('pictures do not move the median', async () => {
    for (let i = 0; i < 9; i++) addScenes(addFile(`v${i}.mp4`, MEDIAN), [5, 0.9]);
    await embed();
    const found = await search();
    expect(found.median).toBeCloseTo(MEDIAN, 5);
    expect(found.considered).toBe(18);
    expect(found.results).toHaveLength(9);
  });

  test('a video without a thumbnail vector stays out, also with pictures', async () => {
    await embed();
    addScenes(addFile('new.mp4', 0.2), [5, 0.9]);
    expect((await search()).results).toEqual([]);
  });

  test('answers other requests while it compares many pictures', async () => {
    const pictures = Array.from({ length: 12 }, (_, i) => [i, 0.1]);
    for (let i = 0; i < 400; i++) addScenes(addFile(`v${i}.mp4`, MEDIAN), ...pictures);
    await embed();
    scenes.load();
    let turns = 0;
    let searching = true;
    const count = () => {
      turns++;
      if (searching) setImmediate(count);
    };
    setImmediate(count);
    await search();
    searching = false;
    expect(turns).toBeGreaterThan(1);
  });
});

describe('the same results as without pictures', () => {
  test('when no pictures are stored, or videos have none', async () => {
    addFile('a.mp4', 0.3);
    addScenes(addFile('b.mp4', 0.26));
    await embed();
    expect(await search()).toEqual(await thumbnailsOnly());
  });

  test('when vectors are not kept, as in store mode, and none are in memory', async () => {
    addScenes(addFile('long.mp4', 0.21), [5, 0.5]);
    start({ keepVectors: false });
    await embed();
    expect(await search()).toEqual(await thumbnailsOnly());
    expect(scenes.status(files).pictures).toBe(1);
  });

  test('when the row is of another version', async () => {
    const video = addFile('long.mp4', 0.21);
    addScenes(video, [5, 0.5]);
    store.set(NAMESPACE, { ...store.get(NAMESPACE, video.url), version: 0 }, video.url);
    await embed();
    expect(await search()).toEqual(await thumbnailsOnly());
  });
});

describe('keeping in step with files and rounds', () => {
  let video;
  beforeEach(async () => {
    video = addFile('long.mp4', 0.24);
    addScenes(video, [40, 0.4]);
    await embed();
    expect((await search()).results).toEqual([{ name: 'long.mp4', score: 0.39, t: 40 }]);
  });
  const thumbnailResult = [{ name: 'long.mp4', score: 0.24 }];

  test('a changed file counts by its thumbnail until its pictures are redone', async () => {
    fs.writeFileSync(fileOf(video.url), 'another recording');
    expect((await search()).results).toEqual(thumbnailResult);
    // The thumbnail is current again, but the row is still of the old file.
    await embed();
    expect((await search()).results).toEqual(thumbnailResult);

    // Unlike the thumbnail, so that it is kept.
    pickFrames.mockResolvedValue([{ t: 7, image: Buffer.from([99]) }]);
    await scenes.backfill(files, { pauseMs: 0 });
    expect((await search()).results).toEqual([{ name: 'long.mp4', score: 0.98, t: 7 }]);
  });

  test('a row that is newer than the thumbnail vector does not count', async () => {
    fs.writeFileSync(fileOf(video.url), 'another recording');
    addScenes(video, [40, 0.4]);
    // Only the scene index starts afresh; the thumbnail is still of the old file.
    start();
    expect((await search()).results).toEqual(thumbnailResult);
  });

  test('a deleted file has no picture result, before and after the next round', async () => {
    fs.rmSync(fileOf(video.url));
    expect((await search()).results).toEqual(thumbnailResult);
    const left = files.filter((file) => file !== video);
    expect(scenes.prune(left)).toBe(1);
    expect((await search()).results).toEqual(thumbnailResult);
    expect((await search(left)).results).toEqual([]);
  });

  test('pictures stored while the server runs are found at once', async () => {
    const added = addFile('added.mp4', 0.05);
    await embed();
    // Unlike the thumbnail and each other, so that both are kept.
    pickFrames.mockResolvedValue([
      { t: 9.1234, image: Buffer.from([60]) },
      { t: 20, image: Buffer.from([99]) },
    ]);
    await scenes.backfill(files, { pauseMs: 0 });
    expect(store.get(NAMESPACE, added.url).frames).toHaveLength(2);
    expect((await search()).results[0]).toEqual({ name: 'added.mp4', score: 0.98, t: 20 });
    // And the same after a restart.
    const before = await search();
    start();
    expect(await search()).toEqual(before);
  });
});

// The live server uses this router, not Express.
describe('GET /media-list on the Bun router', () => {
  const unlocked = `rollcall_vault_session=${encodeURIComponent(auth.signSession(SECRET))}`;
  let router;
  let vaulted;

  beforeEach(() => {
    vaulted = new Set();
    spyOn(vaultStore, 'decorate').mockImplementation((list) =>
      list.map((file) => (vaulted.has(file.url) ? { ...file, vaultId: 'v1' } : file)),
    );
    const list = (dir, base, out) => {
      out.push(...files);
      return true;
    };
    router = createFaceRoutes({
      mediaDataDir: media,
      scanMediaDir: list,
      listMediaDir: list,
      mediaExts: MEDIA_EXTS,
      facesBuildIndex: async () => ({ ok: true }),
      facesStatus: () => ({ running: false }),
      getPersons: () => [],
      getFaceCoverage: () => ({ indexed: [files.at(-1).url], detected: [] }),
      ...Object.fromEntries(
        [
          ...['getDuplicatePersonSuggestions', 'renamePerson', 'mergePerson', 'deletePerson'],
          ...['getPersonWithFaces', 'rejectFace', 'reassignFace', 'unpinFace', 'setFaceCover'],
          ...['deleteMediaFile', 'linkPersonJid'],
        ].map((name) => [name, () => null]),
      ),
      vaultConfigured: true,
      vaultSessionSecret: SECRET,
      routerFactory: createBunRouter,
      staticFactory: staticDirectory,
      ocrMatch: () => ({ t: 3, snippet: 'text' }),
      clipSearch: (text, list, { scenes: useScenes }) =>
        clip.search(text, list, useScenes ? { withScenes: scenes.withScenes } : {}),
      clipStatus: clip.status,
    });
  });
  afterEach(() => mock.restore());

  async function get(params, cookie = unlocked) {
    const query = new URLSearchParams({ smart: '1', search: 'x', ...params });
    const res = await router.dispatch(
      new globalThis.Request(`http://localhost/media-list?${query}`, { headers: { cookie } }),
    );
    expect(res.status).toBe(200);
    return res.json();
  }
  const names = ({ files: list }) => list.map(({ url }) => url.slice('/media-files/'.length));

  test('carries the time of a winning picture only', async () => {
    addScenes(addFile('scene.mp4', 0.1), [61.5, 0.4]);
    addScenes(addFile('thumb.mp4', 0.3), [61.5, 0.2]);
    await embed();
    const body = await get();
    expect(names(body)).toEqual(['scene.mp4', 'thumb.mp4']);
    expect(body.files[0]).toMatchObject({ sceneMatch: { t: 61.5 } });
    expect(body.files[0].score).toBeCloseTo(0.39, 5);
    expect(body.files[1]).not.toHaveProperty('sceneMatch');
    // On-screen text has no part in a smart search, so its time is not given.
    for (const file of body.files) expect(file).not.toHaveProperty('textMatch');
  });

  test('scenes=0 answers as if there were no pictures', async () => {
    addFile('photo.jpg', 0.3);
    addScenes(addFile('scene.mp4', 0.25), [61.5, 0.4]);
    await embed();
    expect(names(await get())).toEqual(['scene.mp4', 'photo.jpg']);
    const without = await get({ scenes: '0' });
    expect(names(without)).toEqual(['photo.jpg', 'scene.mp4']);

    scenes.prune([]);
    expect(await get()).toEqual(without);
  });

  test('works with the filters, sorting and paging of a smart search', async () => {
    addFile('photo.jpg', 0.5, { size: 10, createdAt: 100 });
    for (let i = 0; i < 5; i++)
      addScenes(
        addFile(`v${i}.mp4`, 0.1, { size: 100 * i, createdAt: 1000 * i, duration: 100 + i }),
        [i, 0.3 + i / 100],
      );
    await embed();
    const all = ['photo.jpg', 'v4.mp4', 'v3.mp4', 'v2.mp4', 'v1.mp4', 'v0.mp4'];
    const first = await get({ limit: '4' });
    const second = await get({ limit: '4', offset: '4' });
    expect([...names(first), ...names(second)]).toEqual(all);
    expect(second.files.map(({ sceneMatch }) => sceneMatch.t)).toEqual([1, 0]);
    expect(first).toMatchObject({ total: 6, typeCounts: { image: 1, video: 5 } });

    expect(names(await get({ sort: 'name' }))).toEqual(all);
    expect(names(await get({ type: 'video' }))).toEqual(all.slice(1));
    expect(names(await get({ type: 'image' }))).toEqual(['photo.jpg']);
    expect(names(await get({ minSize: '250' }))).toEqual(['v4.mp4', 'v3.mp4']);
    expect(names(await get({ maxDuration: '101.5' }))).toEqual(['v1.mp4', 'v0.mp4']);
    expect(names(await get({ from: '2500' }))).toEqual(['v4.mp4', 'v3.mp4']);
    expect(names(await get({ coverage: 'no-faces' }))).toEqual(['v4.mp4']);
    vaulted.add(urlOf('v2.mp4'));
    expect(names(await get({ vault: 'vaulted' }))).toEqual(['v2.mp4']);
  });

  test('a locked Vault gives away nothing about its pictures', async () => {
    addScenes(addFile('open.mp4', 0.1), [8, 0.3]);
    const secret = addFile('secret.mp4', 0.1);
    vaulted.add(secret.url);
    await embed();
    const before = await get({}, '');

    addScenes(secret, [33, 0.9]);
    start();
    expect(names(await get())).toEqual(['secret.mp4', 'open.mp4']);
    expect(await get({}, '')).toEqual(before);
    expect(names(before)).toEqual(['open.mp4']);
    expect(before.smart).toEqual({ total: 10, embedded: 10 });
  });
});
