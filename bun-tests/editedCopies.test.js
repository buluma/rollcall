import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-edited-'));
process.env.ROLLCALL_DATA_DIR = path.join(root, 'data');
const express = require('express');
const sharp = require('sharp');
const request = require('../tests/helpers/nativeFetchRequest');
const auth = require('../lib/auth');
const store = require('../lib/sqliteStore');
const indexer = require('../lib/faceIndexer');
const similar = require('../lib/similarShots');
const dedup = require('../lib/dedupScanner');
const { createClipIndex, NAMESPACE } = require('../lib/clipIndex');
const { getOrCreateThumb } = require('../lib/thumbnailer');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS } = require('../lib/mediaScanner');
const vaultStore = require('../lib/vaultStore');
const {
  findCandidates,
  joinEditedCopies,
  verifyPairs,
  PREVIEW_SIZE,
  VECTOR_LENGTH,
} = require('../lib/editedCopyMatch');

const media = path.join(root, 'media');
const thumbsDir = path.join(root, 'thumbs');
const WIDTH = 600;
const HEIGHT = 800;

// A deterministic picture with detail everywhere, unlike any other seed's.
function shapes(seed, count = 30) {
  let state = seed * 7919;
  const next = (max) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };
  return Array.from({ length: count }, () => ({
    x: next(WIDTH),
    y: next(HEIGHT),
    r: 60 + next(150),
    fill: `rgb(${next(256)},${next(256)},${next(256)})`,
  }));
}
function draw(circles) {
  const body = circles.map((c) => `<circle cx="${c.x}" cy="${c.y}" r="${c.r}" fill="${c.fill}"/>`);
  return sharp(
    Buffer.from(
      `<svg width="${WIDTH}" height="${HEIGHT}"><rect width="100%" height="100%" fill="#777"/>${body.join('')}</svg>`,
    ),
  )
    .jpeg({ quality: 90 })
    .toBuffer();
}

const vectors = new Map();
// Vectors at a chosen cosine from their scene's own axis.
function vector(scene, cosine, own) {
  const v = new Float32Array(VECTOR_LENGTH);
  v[scene] = cosine;
  v[100 + own] = Math.sqrt(1 - cosine * cosine);
  return v;
}
let made = 0;
async function save(name, bytes, { scene, cosine = 0.95 } = {}) {
  fs.writeFileSync(path.join(media, name), bytes);
  const file = { url: `/media-files/${name}`, type: 'image' };
  if (scene !== undefined) vectors.set(file.url, vector(scene, cosine, made++));
  return file;
}
// Vectors go through the real index, with only the sidecar's reply made up.
async function indexed(files) {
  let current;
  const index = createClipIndex({
    resolvePath: (url) => path.join(media, url.slice('/media-files/'.length)),
    thumbPath: async (abs, rel, type) =>
      path.join(thumbsDir, path.basename(await getOrCreateThumb(abs, rel, type, thumbsDir))),
    sidecar: { embedImage: async () => ({ ok: true, embedding: vectors.get(current) }) },
  });
  for (const file of files)
    if (vectors.has(file.url)) {
      current = file.url;
      expect((await index.embedFile(file)).ok).toBe(true);
    }
  return index.vectorFor;
}
async function scan(files, { progress = () => {}, signal, clipVectorFor } = {}) {
  return similar.scan(files, media, 6, progress, signal, {
    clipVectorFor: clipVectorFor || (await indexed(files)),
    thumbsDir,
  });
}
const names = (report) =>
  report.groups.map((group) => group.files.map((file) => file.url.slice('/media-files/'.length)));

let original;
beforeAll(async () => {
  fs.mkdirSync(media, { recursive: true });
  original = await draw(shapes(1));
});
beforeEach(() => {
  for (const url of vectors.keys()) store.remove(NAMESPACE, url);
  vectors.clear();
});
afterAll(() => {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// Solid stickers, enough to change the hash but not most of the picture.
const sticker = (width, height, fill) =>
  Buffer.from(
    `<svg width="${width}" height="${height}"><rect width="100%" height="100%" fill="${fill}"/></svg>`,
  );
const stickers = () =>
  sharp(original).composite([
    { input: sticker(150, 140, 'white'), left: 0, top: 110 },
    { input: sticker(150, 140, 'black'), left: 440, top: 530 },
    { input: sticker(75, 140, 'white'), left: 225, top: 400 },
  ]);
const crop = (keep) =>
  sharp(original).extract({
    left: Math.round(WIDTH * (1 - keep) * 0.3),
    top: Math.round(HEIGHT * (1 - keep) * 0.6),
    width: Math.round(WIDTH * keep),
    height: Math.round(HEIGHT * keep),
  });

describe('edited copies in the similar shots scan', () => {
  test.each([
    ['a crop', () => crop(0.75), 'edited'],
    ['a mirror', () => sharp(original).flop(), 'mirrored'],
    ['a mirrored crop', () => crop(0.85).flop(), 'mirrored'],
    ['stickers', stickers, 'edited'],
    [
      'a border',
      () => sharp(original).extend({ left: 70, right: 70, top: 70, bottom: 70 }),
      'edited',
    ],
  ])('finds a copy with %s the hash misses', async (kind, make, match) => {
    const files = [
      await save('original.jpg', original, { scene: 1 }),
      await save(`${kind}.jpg`, await make().jpeg({ quality: 75 }).toBuffer(), { scene: 1 }),
      await save('other.jpg', await draw(shapes(2)), { scene: 2 }),
    ];
    expect(names(await scan(files, { clipVectorFor: () => null }))).toEqual([]);
    const report = await scan(files);
    expect(names(report)).toEqual([['original.jpg', `${kind}.jpg`]]);
    expect(report.groups[0].files[0].match).toBeUndefined();
    expect(report.groups[0].files[1].match).toBe(match);
    expect(report.groups[0].files[1].distance).toBeGreaterThan(6);
  });

  test('a resized copy is still found by its hash', async () => {
    const files = [
      await save('original.jpg', original, { scene: 1 }),
      await save('small.jpg', await sharp(original).resize(300).jpeg().toBuffer(), { scene: 1 }),
    ];
    const report = await scan(files);
    expect(names(report)).toEqual([['original.jpg', 'small.jpg']]);
    expect(report.groups[0].files[1].match).toBeUndefined();
  });

  test('distinct shots stay apart however close CLIP puts them', async () => {
    // The same background with the subject moved and changed, as in one shoot.
    const scene = shapes(3);
    const subject = shapes(4, 12);
    const files = [
      await save('first.jpg', original, { scene: 1, cosine: 0.99 }),
      await save('second.jpg', await draw(shapes(2)), { scene: 1, cosine: 0.99 }),
      await save('pose-a.jpg', await draw(scene), { scene: 1, cosine: 0.99 }),
      await save('pose-b.jpg', await draw([...scene, ...subject]), { scene: 1, cosine: 0.99 }),
    ];
    expect(names(await scan(files))).toEqual([]);
  });

  test('a file without a CLIP vector is compared by hash only', async () => {
    const files = [
      await save('original.jpg', original, { scene: 1 }),
      await save('mirror.jpg', await sharp(original).flop().jpeg().toBuffer()),
      await save('small.jpg', await sharp(original).resize(300).jpeg().toBuffer()),
    ];
    expect(names(await scan(files))).toEqual([['original.jpg', 'small.jpg']]);
  });

  test('a hash group keeps its members when an edited copy joins it', async () => {
    const mirror = await sharp(original).flop().jpeg().toBuffer();
    const files = [
      await save('original.jpg', original, { scene: 1 }),
      await save('mirror.jpg', mirror, { scene: 1 }),
      await save('mirror-small.jpg', await sharp(mirror).resize(300).jpeg().toBuffer()),
    ];
    const report = await scan(files);
    expect(names(report)).toEqual([['original.jpg', 'mirror.jpg', 'mirror-small.jpg']]);
    expect(report.groups[0].files.map((file) => file.match)).toEqual([
      undefined,
      'mirrored',
      'mirrored',
    ]);
  });

  test.each(['finding possible copies', 'reading possible copies', 'checking possible copies'])(
    'cancelling while %s keeps the last report',
    async (phase) => {
      const files = [
        await save('original.jpg', original, { scene: 1 }),
        await save('mirror.jpg', await sharp(original).flop().jpeg().toBuffer(), { scene: 1 }),
      ];
      const { completedAt } = await scan(files);
      const controller = new globalThis.AbortController();
      const progress = (state) => state.phase === phase && controller.abort();
      await expect(scan(files, { progress, signal: controller.signal })).rejects.toThrow(
        'Scan cancelled',
      );
      expect(similar.loadReport(media).completedAt).toBe(completedAt);
    },
  );

  test('an edited copy is never an exact duplicate', async () => {
    const files = [
      await save('original.jpg', original, { scene: 1 }),
      await save('mirror.jpg', await sharp(original).flop().jpeg().toBuffer(), { scene: 1 }),
    ];
    expect((await scan(files)).groups).toHaveLength(1);
    expect(await dedup.scanAndGroup(media, files)).toEqual([]);
  });
});

describe('the similar shots routes', () => {
  const secret = 'edited-copies-secret';
  const unlocked = `rollcall_vault_session=${auth.signSession(secret)}`;
  const send = (app, method, target, cookie) => {
    const pending = request(app)[method](`/similar-shots${target}`);
    return cookie ? pending.set('cookie', cookie) : pending;
  };

  test('a locked Vault hides matches, counts and the saved report', async () => {
    const files = [
      await save('original.jpg', original, { scene: 1 }),
      await save('mirror.jpg', await sharp(original).flop().jpeg().toBuffer(), { scene: 1 }),
    ];
    vaultStore.createItem({
      storageName: 'mirror.jpg',
      originalName: 'mirror.jpg',
      type: 'image',
      size: 5,
      sha256: 'mirror',
    });
    const clipVectorFor = await indexed(files);
    // A new router has nothing in memory, as after a restart.
    const start = () => {
      const app = express();
      app.use(express.json());
      app.use(
        createFaceRoutes({
          ...indexer,
          facesBuildIndex: indexer.buildIndex,
          facesStatus: indexer.getStatus,
          mediaDataDir: media,
          mediaThumbsDir: thumbsDir,
          scanMediaDir: (_dir, _base, out) => void out.push(...files),
          mediaExts: MEDIA_EXTS,
          vaultConfigured: true,
          vaultSessionSecret: secret,
          clipVectorFor,
        }),
      );
      return app;
    };
    const app = start();
    expect((await send(app, 'post', '/scan').send({})).status).toBe(409);
    expect((await send(app, 'post', '/scan', unlocked).send({})).status).toBe(202);
    let report;
    for (let attempt = 0; attempt < 300 && report?.state !== 'complete'; attempt++) {
      await sleep(10);
      const locked = await send(app, 'get', '');
      expect([locked.status, locked.body]).toEqual([403, { error: 'Unlock Vault first' }]);
      report = (await send(app, 'get', '', unlocked)).body;
    }
    expect(report).toMatchObject({ state: 'complete', done: 2, total: 2, groupCount: 1 });
    expect(report.groups[0].files[1]).toMatchObject({
      url: '/media-files/mirror.jpg',
      match: 'mirrored',
    });

    for (const instance of [app, start()]) {
      const locked = await send(instance, 'get', '');
      expect([locked.status, locked.body]).toEqual([403, { error: 'Unlock Vault first' }]);
      expect((await send(instance, 'post', '/cancel').send({})).status).toBe(403);
    }
    expect((await send(start(), 'get', '', unlocked)).body.groupCount).toBe(1);
  });
});

describe('candidates and groups', () => {
  test('each file proposes only its closest few, of its own type', () => {
    const count = 90;
    const all = new Float32Array(count * VECTOR_LENGTH);
    for (let i = 0; i < count; i++) all.set(vector(1, 0.99, i), i * VECTOR_LENGTH);
    const images = findCandidates(all, Array(count).fill('image'));
    expect(images.length / 2).toBeGreaterThan(0);
    // 16 each at most, against 4,005 pairs in all.
    expect(images.length / 2).toBeLessThanOrEqual(count * 16);
    const mixed = Array.from({ length: count }, (_, i) => (i % 2 ? 'image' : 'video'));
    const pairs = findCandidates(all, mixed);
    expect(pairs.length).toBeGreaterThan(0);
    for (let i = 0; i < pairs.length; i += 2) expect(mixed[pairs[i]]).toBe(mixed[pairs[i + 1]]);
  });

  // Called directly: coverage does not see what the scan runs in its worker.
  test('only pairs that show the same picture are kept', async () => {
    const size = PREVIEW_SIZE * PREVIEW_SIZE;
    const pictures = [
      original,
      await crop(0.75).jpeg().toBuffer(),
      await sharp(original).flop().jpeg().toBuffer(),
      await crop(0.85).flop().jpeg().toBuffer(),
      await draw(shapes(2)),
    ];
    // One more than there are pictures: an unreadable one stays blank.
    const previews = new Uint8Array((pictures.length + 1) * size);
    for (const [i, picture] of pictures.entries()) {
      const square = await sharp(picture).resize(480, 480, { fit: 'cover' }).toBuffer();
      const pixels = await sharp(square)
        .greyscale()
        .resize(PREVIEW_SIZE, PREVIEW_SIZE)
        .raw()
        .toBuffer();
      previews.set(pixels, i * size);
    }
    const pairs = Int32Array.from([0, 1, 0, 2, 0, 3, 0, 4, 0, 5]);
    expect(verifyPairs(previews, pairs)).toEqual([
      { a: 0, b: 1, mirrored: false },
      { a: 0, b: 2, mirrored: true },
      { a: 0, b: 3, mirrored: true },
    ]);
  });

  test('matches of matches do not chain into one group', () => {
    const sets = ['a', 'b', 'c'].map((url) => [{ url, type: 'image', distance: 0 }]);
    const hashes = new Map(sets.map(([file]) => [file.url, '0000000000000000']));
    const matches = [
      { a: 0, b: 1, mirrored: false },
      { a: 1, b: 2, mirrored: false },
    ];
    const groups = joinEditedCopies(sets, matches, hashes);
    expect(groups.map((group) => group.files.map((file) => file.url))).toEqual([['a', 'b']]);
  });
});
