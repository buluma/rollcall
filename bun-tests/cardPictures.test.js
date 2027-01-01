/* global Buffer */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const { runBackfillRound } = require('../lib/clipIndex');
const {
  createCardPictures,
  cardFilename,
  cardPictureRatio,
  cardPictureUrl,
  chooseFrame,
  CARD_ROUND_OPTIONS,
  NAMESPACE,
} = require('../lib/cardPictures');

const videoTest = spawnSync('ffmpeg', ['-version']).status === 0 ? test : test.skip;
const FFMPEG_TEST_TIMEOUT_MS = 30_000;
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

const PHOTO = { url: '/media-files/sub/a%20photo.jpg', type: 'image' };
const VIDEO = { url: '/media-files/clip.mp4', type: 'video', duration: 20 };
const relOf = ({ url }) => decodeURIComponent(url.slice('/media-files/'.length));

let dir;
let mediaDir;
let picturesDir;
let store;
let sidecar;
let frames;
let grabbed;

const resolvePath = (url) => path.join(mediaDir, relOf({ url }));
const pictureOf = (file) => path.join(picturesDir, cardFilename(relOf(file)));
const rowOf = ({ url }) => store.rows.get(`${NAMESPACE}/${url}`);
const FACE = {
  x: 120,
  y: 200,
  w: 160,
  h: 200,
  score: 0.9,
  landmarks: [
    [160, 260],
    [240, 260],
    [200, 300],
  ],
};

// A frame with fine stripes, told apart by its color. `faces` is what the face
// service will say about it.
async function drawFrame(color, outPath) {
  const stripes = Buffer.from(
    `<svg width="480" height="853"><defs><pattern id="p" width="6" height="6" patternUnits="userSpaceOnUse"><rect width="3" height="6" fill="white"/></pattern></defs><rect width="480" height="853" fill="url(#p)"/></svg>`,
  );
  const isBlank = color === 'black';
  await sharp({ create: { width: 480, height: 853, channels: 3, background: color } })
    .composite(isBlank ? [] : [{ input: stripes }])
    .jpeg()
    .toFile(outPath);
}

async function colorOf(file) {
  const { channels } = await sharp(pictureOf(file)).stats();
  const [r, g, b] = channels.map(({ mean }) => mean);
  if (Math.max(r, g, b) < 30) return 'black';
  return r > g && r > b ? 'red' : g > b ? 'green' : 'blue';
}

function pictures(overrides = {}) {
  return createCardPictures({
    resolvePath,
    picturesDir,
    store,
    sidecar,
    readFrame: async (videoPath, seconds, outPath) => {
      grabbed.push(seconds);
      const frame = frames(seconds);
      if (!frame) return null;
      await drawFrame(frame.color, outPath);
      sidecar.faces.set(outPath, frame.faces || []);
      return outPath;
    },
    ...overrides,
  });
}

const fill = (cards, files, options) => cards.backfill(files, { pauseMs: 0, ...options });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-card-pictures-'));
  mediaDir = path.join(dir, 'media');
  picturesDir = path.join(dir, 'thumbs');
  fs.mkdirSync(path.join(mediaDir, 'sub'), { recursive: true });
  await sharp({ create: { width: 900, height: 1200, channels: 3, background: 'red' } })
    .jpeg()
    .toFile(resolvePath(PHOTO.url));
  fs.writeFileSync(resolvePath(VIDEO.url), 'video');
  store = memoryStore();
  grabbed = [];
  frames = () => ({ color: 'red', faces: [FACE] });
  sidecar = {
    faces: new Map(),
    health: mock(async () => ({ ok: true })),
    detectFaces: mock(async (file) => ({ ok: true, body: { faces: sidecar.faces.get(file) } })),
  };
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('chooseFrame', () => {
  const frame = (values) => ({
    brightness: 0.5,
    contrast: 0.4,
    shadows: 0,
    highlights: 0,
    sharpness: 0.05,
    faces: [],
    ...values,
  });
  const face = { share: 0.05, frontalness: 0.9, sharpness: 0.04, brightness: 0.5 };

  test('keeps a frame that shows a face, however sharp the others are', () => {
    const current = frame({ faces: [face] });
    expect(chooseFrame(current, [frame({ sharpness: 1, faces: [face] })])).toBe(current);
  });

  test('keeps a frame without a face when no other one has any', () => {
    const current = frame();
    expect(chooseFrame(current, [frame({ sharpness: 1 }), frame()])).toBe(current);
    expect(chooseFrame(current, [])).toBe(current);
  });

  test('takes the frame that shows a face best', () => {
    const side = frame({ faces: [{ ...face, frontalness: 0.1 }] });
    const front = frame({ faces: [face] });
    expect(chooseFrame(frame(), [side, front, side])).toBe(front);
  });

  test('ignores a face that is tiny, blurred or in the dark', () => {
    const current = frame();
    const others = [
      frame({ faces: [{ ...face, share: 0.005 }] }),
      frame({ sharpness: 0.02, faces: [face] }),
      frame({ brightness: 0.05, faces: [face] }),
    ];
    expect(chooseFrame(current, others)).toBe(current);
  });

  test('replaces a dark, washed out or even frame, preferably by one with a face', () => {
    const plain = frame({ sharpness: 0.5 });
    const person = frame({ faces: [face] });
    for (const blank of [{ brightness: 0.05 }, { highlights: 0.6 }, { contrast: 0.02 }]) {
      const current = frame(blank);
      expect(chooseFrame(current, [frame(), plain])).toBe(plain);
      expect(chooseFrame(current, [plain, person])).toBe(person);
      expect(chooseFrame(current, [frame(blank)])).toBe(current);
    }
  });
});

describe('card pictures', () => {
  test('keep the shape of a photo and leave the original alone', async () => {
    const before = fs.readFileSync(resolvePath(PHOTO.url));
    const cards = pictures();
    expect(await fill(cards, [PHOTO])).toMatchObject({ processed: 1, failed: 0 });
    const { width, height } = await sharp(pictureOf(PHOTO)).metadata();
    expect([width, height]).toEqual([480, 640]);
    expect(fs.readFileSync(resolvePath(PHOTO.url))).toEqual(before);
    expect(sidecar.health).not.toHaveBeenCalled();
    expect(cardPictureUrl(resolvePath(PHOTO.url), relOf(PHOTO), picturesDir)).toBe(
      `/api/media/media-thumbs/${cardFilename(relOf(PHOTO))}`,
    );
  });

  test('turn a photo upright, never enlarge it and cut off endless ones', async () => {
    const save = (width, height, orientation) =>
      sharp({ create: { width, height, channels: 3, background: 'red' } })
        .withMetadata(orientation ? { orientation } : {})
        .jpeg()
        .toFile(resolvePath(PHOTO.url));
    for (const [source, expected] of [
      [
        [1600, 900, 6],
        [360, 640],
      ],
      [
        [200, 300],
        [200, 300],
      ],
      [
        [6000, 640],
        [1280, 640],
      ],
    ]) {
      await save(...source);
      store.rows.clear();
      await fill(pictures(), [PHOTO]);
      const { width, height } = await sharp(pictureOf(PHOTO)).metadata();
      expect([width, height]).toEqual(expected);
    }
  });

  test('keep the usual moment of a video that shows a face there', async () => {
    await fill(pictures(), [VIDEO]);
    expect(grabbed).toEqual([2]);
    expect(await sharp(pictureOf(VIDEO)).metadata()).toMatchObject({ width: 360, height: 640 });
    expect(rowOf(VIDEO)).toMatchObject({ url: VIDEO.url, checked: true });
  });

  test('show the moment with a face when the usual one has none', async () => {
    frames = (seconds) =>
      seconds === 10 ? { color: 'green', faces: [FACE] } : { color: 'red', faces: [] };
    await fill(pictures(), [VIDEO]);
    expect(await colorOf(VIDEO)).toBe('green');
  });

  test('show something else than a black moment', async () => {
    frames = (seconds) => ({ color: seconds <= 4 ? 'black' : 'blue' });
    await fill(pictures(), [VIDEO]);
    expect(await colorOf(VIDEO)).toBe('blue');
  });

  test('are made without the face service, and looked at again once it is back', async () => {
    frames = (seconds) =>
      seconds === 10 ? { color: 'green', faces: [FACE] } : { color: 'red', faces: [] };
    const other = { ...VIDEO, url: '/media-files/other.mp4' };
    fs.writeFileSync(resolvePath(other.url), 'video');
    const cards = pictures();
    sidecar.health.mockResolvedValue({ ok: false });
    expect(await fill(cards, [VIDEO, other])).toMatchObject({ processed: 2, failed: 0 });
    expect(await colorOf(VIDEO)).toBe('red');
    expect(cards.status([VIDEO, other])).toEqual({ total: 2, made: 2, unchecked: 2 });
    expect(sidecar.detectFaces).not.toHaveBeenCalled();

    // Still away: nothing is read again.
    grabbed.length = 0;
    expect(await fill(cards, [VIDEO, other])).toMatchObject({ processed: 0 });
    expect(grabbed).toEqual([]);

    // It goes away while the first video is looked at.
    sidecar.health.mockResolvedValue({ ok: true });
    sidecar.detectFaces.mockResolvedValueOnce({ ok: false, error: 'timeout' });
    await fill(cards, [VIDEO, other]);
    expect(sidecar.detectFaces).toHaveBeenCalledTimes(1);
    expect(cards.status([VIDEO, other]).unchecked).toBe(2);

    await fill(cards, [VIDEO, other]);
    expect(await colorOf(VIDEO)).toBe('green');
    expect(cards.status([VIDEO, other]).unchecked).toBe(0);
  });

  test('are made once, and again when the file changes or the picture is gone', async () => {
    const cards = pictures();
    await fill(cards, [PHOTO]);
    expect(await fill(cards, [PHOTO])).toMatchObject({ processed: 0 });
    // Also after a restart.
    expect(await fill(pictures(), [PHOTO])).toMatchObject({ processed: 0 });

    fs.rmSync(pictureOf(PHOTO));
    expect(await fill(cards, [PHOTO])).toMatchObject({ processed: 1 });

    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(resolvePath(PHOTO.url), later, later);
    // The card shows the square thumbnail of the new file until then.
    expect(cardPictureUrl(resolvePath(PHOTO.url), relOf(PHOTO), picturesDir)).toBeNull();
    expect(await fill(cards, [PHOTO])).toMatchObject({ processed: 1 });
  });

  test('of a file that changes meanwhile are thrown away', async () => {
    const cards = pictures({
      readFrame: async (videoPath, seconds, outPath) => {
        fs.writeFileSync(videoPath, 'a longer video');
        await drawFrame('red', outPath);
        return outPath;
      },
    });
    sidecar.health.mockResolvedValue({ ok: false });
    expect(await fill(cards, [VIDEO])).toMatchObject({ processed: 0, failed: 0 });
    expect(fs.readdirSync(picturesDir)).toEqual([]);
    expect(rowOf(VIDEO)).toBeUndefined();
  });

  test('of a broken file are given up after three rounds, without logging its name', async () => {
    fs.writeFileSync(resolvePath(PHOTO.url), 'not a photo');
    const cards = pictures();
    for (let i = 0; i < 3; i++) {
      const counts = await fill(cards, [PHOTO]);
      expect(counts).toMatchObject({ failed: 1, lastError: 'unreadable' });
    }
    expect(await fill(cards, [PHOTO])).toMatchObject({ failed: 0, processed: 0 });
    expect(fs.readdirSync(picturesDir)).toEqual([]);
  });

  test('go with their file, but not after an incomplete scan', async () => {
    const cards = pictures();
    await fill(cards, [PHOTO]);
    const round = (options) =>
      runBackfillRound(cards, [], { ...CARD_ROUND_OPTIONS, pauseMs: 0, ...options });
    await round({ scanComplete: false });
    expect(fs.existsSync(pictureOf(PHOTO))).toBe(true);
    // Also while the pictures are switched off.
    expect(await round({ enabled: false })).toMatchObject({ pruned: 1 });
    expect(fs.existsSync(pictureOf(PHOTO))).toBe(false);
    expect(cards.hasRows()).toBe(false);
  });

  test('wait for other work, and a round ends in time', async () => {
    let busy = 2;
    const cards = pictures();
    await fill(cards, [PHOTO], { isBusy: () => busy-- > 0, busyCheckMs: 1 });
    expect(rowOf(PHOTO)).toBeDefined();
    store.rows.clear();
    const late = pictures();
    await fill(late, [PHOTO], { isBusy: () => true, busyCheckMs: 1, maxMs: 20 });
    expect(rowOf(PHOTO)).toBeUndefined();
  });

  videoTest(
    'come from a real video',
    async () => {
      // One second of black, then a test picture.
      execFileSync('ffmpeg', [
        ...['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=360x640:d=1:r=10'],
        ...['-f', 'lavfi', '-i', 'testsrc2=s=360x640:d=4:r=10'],
        ...['-filter_complex', '[0][1]concat=n=2,format=yuv420p', '-g', '5', '-y'],
        resolvePath(VIDEO.url),
      ]);
      sidecar.detectFaces.mockResolvedValue({ ok: true, body: { faces: [] } });
      const cards = createCardPictures({ resolvePath, picturesDir, store, sidecar });
      expect(await fill(cards, [{ ...VIDEO, duration: null }])).toMatchObject({ processed: 1 });
      expect(await sharp(pictureOf(VIDEO)).metadata()).toMatchObject({ width: 360, height: 640 });
      expect(await colorOf(VIDEO)).not.toBe('black');
      expect(fs.readdirSync(picturesDir)).toHaveLength(1);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );
});

test('the shape of a picture is known, follows a new picture, and is missing without one', async () => {
  const rel = 'sub/a photo.jpg';
  const picture = path.join(picturesDir, cardFilename(rel));
  const ratio = () => cardPictureRatio(rel, picturesDir);
  const draw = async (width, height, at) => {
    fs.mkdirSync(picturesDir, { recursive: true });
    await sharp({ create: { width, height, channels: 3, background: 'red' } })
      .jpeg()
      .toFile(picture);
    fs.utimesSync(picture, at, at);
  };
  expect(await ratio()).toBe(null);
  await draw(360, 640, 1000);
  expect([await ratio(), await ratio()]).toEqual([0.563, 0.563]);
  await draw(640, 360, 2000);
  expect(await ratio()).toBe(1.778);
  fs.writeFileSync(picture, 'not a picture');
  expect(await ratio()).toBe(null);
  fs.rmSync(picture);
  expect(await ratio()).toBe(null);
});
