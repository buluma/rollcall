/* global Buffer, setTimeout */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const require = createRequire(import.meta.url);
const { createClipIndex, encodeVector, runBackfillRound } = require('../lib/clipIndex');
const {
  createSceneIndex,
  sceneMode,
  SCENE_ROUND_OPTIONS,
  NAMESPACE,
} = require('../lib/sceneIndex');

const videoTest = spawnSync('ffmpeg', ['-version']).status === 0 ? test : test.skip;
const FFMPEG_TEST_TIMEOUT_MS = 30_000;

// Unit vectors along one axis: the same axis is the same scene.
function vec(axis) {
  const v = new Float32Array(512);
  v[axis] = 1;
  return v;
}

const clone = (value) => JSON.parse(JSON.stringify(value));

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    set: (ns, value, key) => rows.set(`${ns}/${key}`, clone(value)),
    remove: (ns, key) => rows.delete(`${ns}/${key}`),
    listAll: (ns) =>
      [...rows].filter(([key]) => key.startsWith(`${ns}/`)).map(([, value]) => clone(value)),
  };
}

const video = (name, duration = 90) => ({ url: `/media-files/${name}`, type: 'video', duration });
const A = video('a.mp4');
const B = video('b.mp4');
const C = video('c.mp4');
// Set by the thumbnail stand-in and pickFrames below.
const THUMBNAIL_AXIS = 0;

let dir;
let store;
let sidecar;
let pickFrames;
let readDuration;

const resolvePath = (url) => path.join(dir, url.slice('/media-files/'.length));
const rowOf = ({ url }) => store.rows.get(`${NAMESPACE}/${url}`);
const storedNames = () =>
  store.listAll(NAMESPACE).map(({ url }) => url.slice('/media-files/'.length));

function index(overrides = {}) {
  return createSceneIndex({
    resolvePath,
    thumbnailVectorFor: () => vec(THUMBNAIL_AXIS),
    store,
    sidecar,
    pickFrames,
    readDuration,
    ...overrides,
  });
}

const fill = (scenes, files, options) => scenes.backfill(files, { pauseMs: 0, ...options });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-scene-index-'));
  for (const { url } of [A, B, C]) fs.writeFileSync(resolvePath(url), url);
  store = memoryStore();
  // An "image" is the axis of its vector.
  sidecar = {
    health: mock(async () => ({ ok: true })),
    embedImage: mock(async (image) => ({ ok: true, embedding: vec(image[0]) })),
  };
  pickFrames = mock(async () => [
    { t: 12.34567, image: Buffer.from([1]) },
    { t: 40, image: Buffer.from([THUMBNAIL_AXIS]) },
    { t: 71, image: Buffer.from([2]) },
  ]);
  readDuration = mock(async () => 90);
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('sceneMode', () => {
  test.each([
    [undefined, 'off'],
    ['', 'off'],
    ['off', 'off'],
    [' Store ', 'store'],
  ])('%p is %p, without a warning', (value, mode) => {
    const logger = { warn: mock() };
    expect(sceneMode(value, logger)).toBe(mode);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test.each([
    ['search', 'not available yet'],
    ['true', 'must be "off" or "store"'],
  ])('%p is off, and says so', (value, message) => {
    const logger = { warn: mock() };
    expect(sceneMode(value, logger)).toBe('off');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain(message);
  });
});

describe('storing scenes', () => {
  test('keeps the time and vector of each scene the thumbnail does not show', async () => {
    const scenes = index();
    expect(await fill(scenes, [A])).toMatchObject({ processed: 1, failed: 0 });

    const { mtimeMs, size } = fs.statSync(resolvePath(A.url));
    expect(rowOf(A)).toEqual({
      version: 1,
      url: A.url,
      mtimeMs,
      size,
      frames: [
        { t: 12.346, v: encodeVector(vec(1)) },
        { t: 71, v: encodeVector(vec(2)) },
      ],
    });
    expect(pickFrames.mock.calls[0]).toEqual([
      resolvePath(A.url),
      { duration: 90, signal: expect.anything() },
    ]);
    expect(scenes.status([A, B])).toEqual({ total: 2, checked: 1, pictures: 2 });
  });

  test('a video that always looks the same is not looked at again', async () => {
    pickFrames.mockResolvedValue([]);
    await fill(index(), [A]);
    expect(rowOf(A).frames).toEqual([]);

    await fill(index(), [A]);
    expect(pickFrames).toHaveBeenCalledTimes(1);
  });

  test('leaves out photos, short videos and files without a thumbnail vector', async () => {
    const files = [{ url: '/media-files/a.mp4', type: 'image' }, video('b.mp4', 60), C];
    const scenes = index({ thumbnailVectorFor: (url) => (url === C.url ? null : vec(0)) });
    await fill(scenes, files);
    expect(store.rows.size).toBe(0);
    expect(sidecar.health).not.toHaveBeenCalled();
  });

  test('a video of unknown length is measured once', async () => {
    const unknown = { ...A, duration: undefined };
    readDuration.mockResolvedValue(700);
    await fill(index(), [unknown]);
    await fill(index(), [unknown]);
    expect(readDuration).toHaveBeenCalledTimes(1);
    expect(pickFrames.mock.calls[0][1].duration).toBe(700);
  });

  test('goes on after a restart, and redoes a file that changed', async () => {
    await fill(index(), [A]);
    await fill(index(), [A, B]);
    expect(pickFrames).toHaveBeenCalledTimes(2);

    fs.writeFileSync(resolvePath(A.url), 'another recording');
    pickFrames.mockResolvedValue([{ t: 5, image: Buffer.from([7]) }]);
    await fill(index(), [A, B]);
    expect(pickFrames).toHaveBeenCalledTimes(3);
    expect(rowOf(A).frames).toEqual([{ t: 5, v: encodeVector(vec(7)) }]);
  });

  test.each([
    ['changes', () => fs.writeFileSync(resolvePath(A.url), 'changed meanwhile')],
    ['is deleted', () => fs.rmSync(resolvePath(A.url))],
  ])('nothing is stored for a file that %s while it is read', async (_, act) => {
    pickFrames.mockImplementation(async () => {
      act();
      return [{ t: 5, image: Buffer.from([1]) }];
    });
    expect(await fill(index(), [A])).toMatchObject({ processed: 0, failed: 0 });
    expect(store.rows.size).toBe(0);
  });

  test('rows of deleted files go, also those of an older version', async () => {
    const scenes = index();
    await fill(scenes, [A, B]);
    expect(scenes.prune([A])).toBe(1);
    expect(storedNames()).toEqual(['a.mp4']);

    store.set(NAMESPACE, { ...rowOf(A), version: 0 }, A.url);
    const later = index();
    expect(later.pendingFiles([A])).toEqual([A]);
    expect(later.prune([])).toBe(1);
    expect(later.hasRows()).toBe(false);
    expect(store.rows.size).toBe(0);
  });
});

describe('off', () => {
  test('reads, embeds and writes nothing but still drops rows of deleted files', async () => {
    await fill(index(), [A, B]);
    pickFrames.mockClear();
    sidecar.health.mockClear();
    sidecar.embedImage.mockClear();
    const scenes = index();
    const logger = { info: mock(), warn: mock() };
    // B is gone, and C would be new.
    const round = await runBackfillRound(scenes, [A, C], {
      ...SCENE_ROUND_OPTIONS,
      logger,
      enabled: false,
    });

    expect(round).toMatchObject({ processed: 0, pruned: 1 });
    expect(storedNames()).toEqual(['a.mp4']);
    for (const call of [pickFrames, readDuration, sidecar.health, sidecar.embedImage])
      expect(call).not.toHaveBeenCalled();
  });
});

describe('waiting for other work', () => {
  test('starts nothing while thumbnails are missing or other work runs', async () => {
    await fill(index(), [A], { isReady: () => false });
    await fill(index(), [A], { isBusy: () => true });
    expect(sidecar.health).not.toHaveBeenCalled();
    expect(pickFrames).not.toHaveBeenCalled();
  });

  test('does not ask about thumbnails when every video is done', async () => {
    await fill(index(), [A]);
    const isReady = mock(() => true);
    await fill(index(), [A], { isReady });
    expect(isReady).not.toHaveBeenCalled();
  });

  test('other work stops the video being read, and the next round does it again', async () => {
    let busy = false;
    pickFrames.mockImplementationOnce(
      (_, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
          busy = true;
        }),
    );
    const scenes = index();
    expect(await fill(scenes, [A, B], { isBusy: () => busy })).toMatchObject({
      processed: 0,
      failed: 0,
    });
    expect(store.rows.size).toBe(0);
    expect(pickFrames).toHaveBeenCalledTimes(1);

    busy = false;
    expect(await fill(scenes, [A, B], { isBusy: () => busy })).toMatchObject({ processed: 2 });
  });

  test('a round ends when its time is up', async () => {
    const scenes = index();
    pickFrames.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return [];
    });
    expect(await fill(scenes, [A, B, C], { maxMs: 20 })).toMatchObject({ processed: 1 });
    expect(await fill(scenes, [A, B, C])).toMatchObject({ processed: 2 });
  });
});

describe('failures', () => {
  test('nothing is decoded while the sidecar is away', async () => {
    sidecar.health.mockResolvedValue({ ok: false, error: 'timeout' });
    const logger = { info: mock(), warn: mock() };
    await runBackfillRound(index(), [A, B], { ...SCENE_ROUND_OPTIONS, logger, pauseMs: 0 });
    expect(pickFrames).not.toHaveBeenCalled();
    expect(logger.warn.mock.calls).toEqual([
      [
        'scene pictures: stopped after 1 failures in a row (last: timeout); checked 0, pruned 0 (0/2 long videos checked, 0 pictures stored)',
      ],
    ]);
  });

  test('five sidecar failures in a row end the round, and nothing is half stored', async () => {
    const files = Array.from({ length: 7 }, (_, i) => video(`${i}.mp4`));
    for (const { url } of files) fs.writeFileSync(resolvePath(url), url);
    sidecar.embedImage
      .mockResolvedValueOnce({ ok: true, embedding: vec(1) })
      .mockResolvedValue({ ok: false, error: 'embedding_failed' });
    const scenes = index();
    expect(await fill(scenes, files)).toEqual({
      processed: 0,
      failed: 5,
      stoppedEarly: true,
      lastError: 'embedding_failed',
    });
    expect(store.rows.size).toBe(0);

    // The two that were not reached come first, so failing ones cannot hold them up.
    pickFrames.mockClear();
    await fill(scenes, files);
    expect(pickFrames.mock.calls.slice(0, 2).map(([file]) => path.basename(file))).toEqual([
      '5.mp4',
      '6.mp4',
    ]);
  });

  test('a broken file is set aside after three rounds, until it changes', async () => {
    pickFrames.mockImplementation(async (file) => {
      if (file === resolvePath(A.url)) throw new Error('ffmpeg: failed');
      return [];
    });
    const scenes = index();
    expect(await fill(scenes, [A, B])).toEqual({
      processed: 1,
      failed: 1,
      stoppedEarly: false,
      lastError: 'read_failed:ffmpeg: failed',
    });
    for (let round = 0; round < 4; round++) await fill(scenes, [A, B]);
    const readsOfA = () => pickFrames.mock.calls.filter(([file]) => file.endsWith('a.mp4')).length;
    expect(readsOfA()).toBe(3);

    fs.writeFileSync(resolvePath(A.url), 'repaired');
    await fill(scenes, [A, B]);
    expect(readsOfA()).toBe(4);
  });

  test('a picture the sidecar cannot read counts against its file, not the sidecar', async () => {
    sidecar.embedImage.mockResolvedValue({ ok: false, error: 'image_decode_failed' });
    expect(await fill(index(), [A, B, C], { maxConsecutiveFailures: 2 })).toMatchObject({
      failed: 3,
      stoppedEarly: false,
    });
  });

  test('an unreadable length is a failure that does not name the file', async () => {
    readDuration.mockRejectedValue(new Error('Command failed: ffprobe a.mp4'));
    const result = await fill(index(), [{ ...A, duration: undefined }]);
    expect(result.failed).toBe(1);
    expect(result.lastError).not.toContain('a.mp4');
  });
});

test('search, more like this and stored thumbnail vectors do not change', async () => {
  const files = [A, B, C];
  const vectors = { 'a.mp4': vec(0), 'b.mp4': vec(0), 'c.mp4': vec(5) };
  const clip = () =>
    createClipIndex({
      store,
      resolvePath,
      thumbPath: async (absPath) => {
        const thumb = `${absPath}.thumb`;
        fs.writeFileSync(thumb, path.basename(absPath));
        return thumb;
      },
      sidecar: {
        embedImage: async (bytes) => ({ ok: true, embedding: vectors[bytes.toString()] }),
        // Matches only scene pictures, which must not be found.
        embedText: async () => ({ ok: true, embedding: vec(1) }),
      },
    });
  await clip().backfill(files, { pauseMs: 0 });
  // Read afresh, as after a restart.
  const answers = async () => {
    const thumbnails = clip();
    return {
      search: await thumbnails.search('x', files),
      similar: thumbnails.similar(A.url, files),
      vectors: files.map(({ url }) => thumbnails.vectorFor(url)),
      status: thumbnails.status(files),
      pending: thumbnails.pendingFiles(files),
    };
  };
  const before = await answers();
  expect(before.search.results).toEqual([]);
  expect(before.similar.results.map(({ file }) => file.url)).toEqual([B.url]);

  await fill(index({ thumbnailVectorFor: clip().vectorFor }), files);

  expect(store.listAll(NAMESPACE).flatMap(({ frames }) => frames).length).toBeGreaterThan(0);
  expect(await answers()).toEqual(before);
});

videoTest(
  'stores the scenes of a real video without writing a frame to disk',
  async () => {
    const colors = ['red', 'blue', 'white'];
    execFileSync('ffmpeg', [
      ...['-loglevel', 'error', '-y'],
      ...colors.flatMap((color) => ['-f', 'lavfi', '-i', `color=${color}:s=64x64:r=5:d=21`]),
      ...['-filter_complex', '[0][1][2]concat=n=3[v]', '-map', '[v]'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', resolvePath(A.url)],
    ]);
    const temp = path.join(dir, 'temp');
    fs.mkdirSync(temp);
    const savedTemp = process.env.TMPDIR;
    process.env.TMPDIR = temp;
    const written = spyOn(require('fs'), 'writeFileSync');
    let axis = 0;
    sidecar.embedImage.mockImplementation(async () => ({ ok: true, embedding: vec(++axis) }));
    try {
      const before = fs.readdirSync(dir);
      const result = await fill(index({ pickFrames: undefined }), [{ ...A, duration: 63 }]);
      expect(result).toMatchObject({ processed: 1, failed: 0 });
      expect(rowOf(A).frames.map(({ t }) => Math.floor(t / 21))).toEqual([1, 2]);
      expect(fs.readdirSync(dir)).toEqual(before);
      expect(fs.readdirSync(temp)).toEqual([]);
      expect(written).not.toHaveBeenCalled();
    } finally {
      written.mockRestore();
      if (savedTemp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTemp;
    }
  },
  FFMPEG_TEST_TIMEOUT_MS,
);
