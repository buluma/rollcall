import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-burst-'));
const savedDataDir = process.env.ROLLCALL_DATA_DIR;
process.env.ROLLCALL_DATA_DIR = path.join(root, 'data');
const express = require('express');
const sharp = require('sharp');
const request = require('../tests/helpers/nativeFetchRequest');
const auth = require('../lib/auth');
const store = require('../lib/sqliteStore');
const indexer = require('../lib/faceIndexer');
const vaultStore = require('../lib/vaultStore');
const { createBunRouter, staticDirectory } = require('../lib/bunRouter');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { scoreImage } = require('../lib/imageQuality');
const { MEDIA_EXTS, scanMediaDir } = require('../lib/mediaScanner');
const { createBurstKeeper, recommend } = require('../lib/burstKeeper');

// Drawing and measuring pictures is slow on a busy machine; bun's 5 s default is tight.
setDefaultTimeout(30_000);

const media = path.join(root, 'media');
const WIDTH = 900;
const HEIGHT = 600;
const urlOf = (name) => `/media-files/${name}`;
const shot = (name) => ({ url: urlOf(name), type: 'image', distance: 0 });

let picture;

beforeAll(async () => {
  let state = 7;
  const next = (max) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };
  const boxes = Array.from(
    { length: 500 },
    () =>
      `<rect x="${next(WIDTH)}" y="${HEIGHT / 3 + next(HEIGHT)}" width="${4 + next(60)}" height="${4 + next(60)}" fill="hsl(${next(360)},40%,${25 + next(55)}%)"/>`,
  );
  picture = await sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}"><rect width="100%" height="100%" fill="#8a9099"/>${boxes.join('')}</svg>`,
    ),
  )
    .removeAlpha()
    .png()
    .toBuffer();
});

beforeEach(() => {
  fs.rmSync(media, { recursive: true, force: true });
  fs.mkdirSync(media, { recursive: true });
  for (const name of [
    'similar-shots-report',
    'similar-shots-hashes',
    'similar-shots-scores',
    'similar-shots-keepers',
  ])
    store.remove(name);
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
  else process.env.ROLLCALL_DATA_DIR = savedDataDir;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A photo's scores, as scoreImage() gives them. `faces` holds the clearance of each. */
function scores({ sharpness = 0.6, exposure = 0.9, faces = [] } = {}) {
  return {
    sharpness: { score: sharpness },
    exposure: { score: exposure },
    noise: { score: 1 },
    composition: { score: 0.5 },
    face: {
      present: faces.length > 0,
      score: faces.length ? 0.5 : null,
      faces: faces.map((clearance) => ({ clearance, score: 0.5 })),
    },
  };
}

const pick = (photos) =>
  recommend(Object.entries(photos).map(([url, score]) => ({ url, score: scores(score) })));

describe('which photo is recommended', () => {
  test('the clearly sharpest, with the reason', () => {
    expect(pick({ a: { sharpness: 0.4 }, b: { sharpness: 0.7 } })).toEqual({
      state: 'recommended',
      url: 'b',
      reason: 'The other photo is clearly less sharp.',
    });
  });

  test('a small gap in sharpness or exposure is a tie, not an invented winner', () => {
    expect(
      pick({ b: { sharpness: 0.7, exposure: 0.8 }, a: { sharpness: 0.6, exposure: 0.9 } }),
    ).toEqual({
      state: 'tie',
      tied: ['a', 'b'],
      reason: 'No clear difference in faces, sharpness or exposure.',
    });
  });

  test('a large exposure gap decides between equally sharp photos only', () => {
    expect(
      pick({ a: { sharpness: 0.7, exposure: 0.4 }, b: { sharpness: 0.6, exposure: 0.9 } }),
    ).toEqual({
      state: 'recommended',
      url: 'b',
      reason: 'The other photo is clearly worse exposed.',
    });
    expect(
      pick({ a: { sharpness: 0.7, exposure: 0.4 }, b: { sharpness: 0.3, exposure: 0.9 } }),
    ).toMatchObject({ url: 'a' });
  });

  test('a tie names only the photos still in it and says why the others are not', () => {
    expect(
      pick({
        d: { sharpness: 0.7 },
        a: { sharpness: 0.2 },
        c: { sharpness: 0.65 },
        b: { sharpness: 0.3 },
      }),
    ).toEqual({
      state: 'tie',
      tied: ['c', 'd'],
      reason: 'The other 2 photos are clearly less sharp.',
    });
  });

  test('a group shot does not lose anyone to a sharper frame', () => {
    expect(
      pick({
        everyone: { sharpness: 0.3, faces: [1, 1, 1] },
        missing: { sharpness: 0.9, faces: [1, 1] },
        soft: { sharpness: 0.05, faces: [1, 1, 1] },
      }),
    ).toEqual({
      state: 'recommended',
      url: 'everyone',
      reason: 'Of the other photos, 1 shows fewer faces and 1 is clearly less sharp.',
    });
  });

  test('a face cut off at the edge counts against a photo', () => {
    expect(
      pick({ cut: { sharpness: 0.9, faces: [1, 0] }, whole: { sharpness: 0.4, faces: [1, 0.6] } }),
    ).toEqual({
      state: 'recommended',
      url: 'whole',
      reason: 'The other photo cuts off more faces.',
    });
  });

  test('the overall face, noise and composition scores do not count', () => {
    const plain = scores({ faces: [1] });
    const praised = scores({ faces: [1] });
    plain.face.score = plain.noise.score = plain.composition.score = 0;
    praised.face.score = praised.composition.score = 1;
    expect(
      recommend([
        { url: 'plain', score: plain },
        { url: 'praised', score: praised },
      ]).state,
    ).toBe('tie');
  });

  test('the order of the photos changes nothing', () => {
    // Each is close to the next, so comparing them in pairs would go in circles.
    const photos = [
      { url: 'a', score: scores({ sharpness: 0.8, exposure: 0.5 }) },
      { url: 'b', score: scores({ sharpness: 0.65, exposure: 0.6 }) },
      { url: 'c', score: scores({ sharpness: 0.5, exposure: 0.95 }) },
    ];
    const expected = recommend(photos);
    expect(expected).toMatchObject({ state: 'tie', tied: ['a', 'b'] });
    for (const order of [
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ])
      expect(recommend(order.map((i) => photos[i]))).toEqual(expected);
  });
});

async function save(name, image = sharp(picture)) {
  fs.writeFileSync(path.join(media, name), await image.png({ compressionLevel: 1 }).toBuffer());
}

/** Compares until there is an answer, as the page does. */
async function compareAll(keeper, group) {
  const progress = [];
  for (;;) {
    const result = await keeper.compare(group);
    if (result.state !== 'comparing') return { result, progress };
    progress.push([result.done, result.total]);
  }
}

describe('comparing a group', () => {
  const NAMES = ['a.png', 'b.png', 'c.png'];
  const group = (...names) => ({ files: names.map(shot) });

  /** A scorer that answers by file name and remembers what it was asked. */
  function stub(byName = {}) {
    const calls = [];
    const score = async (file) => {
      const name = path.basename(file);
      calls.push(name);
      return scores(byName[name]);
    };
    return { calls, score };
  }
  const keeperWith = (score, options) =>
    createBurstKeeper({ mediaDataDir: media, scoreImage: score, ...options });

  beforeEach(() => {
    for (const name of NAMES) fs.writeFileSync(path.join(media, name), name);
  });

  test('scores one photo per call and reports progress', async () => {
    const { calls, score } = stub({ 'b.png': { sharpness: 0.9 } });
    const { result, progress } = await compareAll(keeperWith(score), group(...NAMES));

    expect(progress).toEqual([
      [1, 3],
      [2, 3],
    ]);
    expect(calls).toEqual(NAMES);
    expect(result).toMatchObject({ state: 'recommended', url: urlOf('b.png') });
  });

  test('never scores two photos at once, whoever asks', async () => {
    let active = 0;
    let most = 0;
    let count = 0;
    const keeper = keeperWith(async () => {
      most = Math.max(most, ++active);
      count++;
      await sleep(5);
      active--;
      return scores();
    });
    await Promise.all([
      compareAll(keeper, group(...NAMES)),
      compareAll(keeper, group(...NAMES)),
      compareAll(keeper, group('b.png', 'c.png')),
    ]);
    expect([most, count]).toEqual([1, 3]);
  });

  test('reuses scores after a restart, but not for a changed file or scoring version', async () => {
    const { calls, score } = stub();
    const run = async (options) => {
      calls.length = 0;
      await compareAll(keeperWith(score, options), group(...NAMES));
      return [...calls];
    };
    expect(await run()).toEqual(NAMES);
    expect(await run()).toEqual([]);
    fs.writeFileSync(path.join(media, 'b.png'), 'another picture');
    expect(await run()).toEqual(['b.png']);
    expect(await run({ version: 'next' })).toEqual(NAMES);
  });

  test('a photo that changes while it is scored is not given the old score', async () => {
    const file = path.join(media, 'a.png');
    const { score } = stub();
    const keeper = keeperWith(async (asked) => {
      if (asked.endsWith('a.png')) fs.writeFileSync(file, 'changed meanwhile');
      return score(asked);
    });
    await expect(compareAll(keeper, group(...NAMES))).rejects.toThrow('changed');
    const again = stub();
    await compareAll(keeperWith(again.score), group(...NAMES));
    expect(again.calls).toContain('a.png');
  });

  test('copies and videos neither compete nor push the original out', async () => {
    for (const name of ['mirror.png', 'crop.png', 'clip.mp4'])
      fs.writeFileSync(path.join(media, name), name);
    const best = { sharpness: 1, exposure: 1, faces: [1, 1, 1] };
    const { calls, score } = stub({
      'b.png': { sharpness: 0.9 },
      'mirror.png': best,
      'crop.png': best,
      'clip.mp4': best,
    });
    const mixed = {
      files: [
        shot('a.png'),
        shot('b.png'),
        { ...shot('mirror.png'), match: 'mirrored' },
        { ...shot('crop.png'), match: 'edited' },
        { ...shot('clip.mp4'), type: 'video' },
      ],
    };
    const keeper = keeperWith(score);
    expect((await compareAll(keeper, mixed)).result).toEqual({
      state: 'recommended',
      url: urlOf('b.png'),
      reason: 'The other photo is clearly less sharp.',
    });
    expect(calls).toEqual(['a.png', 'b.png']);
    for (const name of ['mirror.png', 'crop.png', 'clip.mp4'])
      expect(keeper.choose(mixed, urlOf(name), true)).toBe(false);
  });

  test('one photo among copies is not compared at all', async () => {
    const { calls, score } = stub();
    const files = [shot('a.png'), { ...shot('b.png'), match: 'edited' }];
    expect(await keeperWith(score).compare({ files })).toEqual({ state: 'nothing-to-compare' });
    expect(calls).toEqual([]);
  });

  test('photos deleted since the scan, and links out of the library, are left out', async () => {
    fs.rmSync(path.join(media, 'a.png'));
    fs.writeFileSync(path.join(root, 'outside.png'), 'outside');
    fs.symlinkSync(path.join(root, 'outside.png'), path.join(media, 'link.png'));
    const { calls, score } = stub({ 'c.png': { sharpness: 0.9 } });
    const { result } = await compareAll(keeperWith(score), group(...NAMES, 'link.png'));
    expect(result).toMatchObject({ state: 'recommended', url: urlOf('c.png') });
    expect(calls).toEqual(['b.png', 'c.png']);
  });

  test('a failure is an error, and what was scored before it is kept', async () => {
    const { calls, score } = stub();
    const failing = keeperWith(async (file) => {
      if (file.endsWith('b.png')) throw new Error('face detection failed: timeout');
      return score(file);
    });
    await expect(compareAll(failing, group(...NAMES))).rejects.toThrow('timeout');
    // The failure must not block the photos after it either.
    await compareAll(keeperWith(score), group(...NAMES));
    expect(calls).toEqual(['a.png', 'b.png', 'c.png']);
    await expect(failing.compare(group(...NAMES))).resolves.toMatchObject({ state: 'tie' });
  });

  describe('the choice of the user', () => {
    const { score } = stub();
    const choiceIn = (keeper, ...names) => keeper.withChoices([group(...names)])[0].keeper;

    test('can be made, replaced and cleared, and survives a restart', () => {
      const all = group(...NAMES);
      expect(choiceIn(keeperWith(score), ...NAMES)).toBeUndefined();
      expect(keeperWith(score).choose(all, urlOf('a.png'), true)).toBe(true);
      expect(choiceIn(keeperWith(score), ...NAMES)).toEqual({ url: urlOf('a.png'), added: 0 });
      keeperWith(score).choose(all, urlOf('c.png'), true);
      expect(choiceIn(keeperWith(score), ...NAMES)).toEqual({ url: urlOf('c.png'), added: 0 });
      keeperWith(score).choose(all, urlOf('c.png'), false);
      expect(choiceIn(keeperWith(score), ...NAMES)).toBeUndefined();
    });

    test('stays when the group grows, and says how many photos are new', () => {
      const keeper = keeperWith(score);
      keeper.choose(group('a.png', 'b.png'), urlOf('b.png'), true);
      expect(choiceIn(keeper, ...NAMES)).toEqual({ url: urlOf('b.png'), added: 1 });
      expect(choiceIn(keeper, 'b.png', 'c.png')).toEqual({ url: urlOf('b.png'), added: 1 });
    });

    test('lapses while its photo is gone from the group, and does not move to another', () => {
      const keeper = keeperWith(score);
      keeper.choose(group(...NAMES), urlOf('a.png'), true);
      expect(choiceIn(keeper, 'b.png', 'c.png')).toBeUndefined();
      expect(choiceIn(keeper, ...NAMES)).toEqual({ url: urlOf('a.png'), added: 0 });
      const asCopy = [{ ...shot('a.png'), match: 'edited' }, shot('b.png'), shot('c.png')];
      expect(keeper.withChoices([{ files: asCopy }])[0].keeper).toBeUndefined();
      fs.rmSync(path.join(media, 'a.png'));
      expect(choiceIn(keeper, ...NAMES)).toBeUndefined();
    });

    test('when groups with a choice each become one, the latest counts', async () => {
      fs.writeFileSync(path.join(media, 'd.png'), 'd.png');
      const keeper = keeperWith(score);
      keeper.choose(group('c.png', 'd.png'), urlOf('d.png'), true);
      await sleep(2);
      keeper.choose(group('a.png', 'b.png'), urlOf('a.png'), true);
      expect(choiceIn(keeper, ...NAMES, 'd.png')).toEqual({ url: urlOf('a.png'), added: 2 });
      // They split again: nothing was lost by only looking.
      expect(choiceIn(keeper, 'c.png', 'd.png')).toEqual({ url: urlOf('d.png'), added: 0 });
      // Clearing the joined group clears it as a whole, so no older choice reappears.
      keeper.choose(group(...NAMES, 'd.png'), urlOf('a.png'), false);
      expect(choiceIn(keeper, ...NAMES, 'd.png')).toBeUndefined();
    });
  });
});

describe('the similar shots routes', () => {
  const secret = 'burst-keeper-secret';
  const unlocked = `rollcall_vault_session=${auth.signSession(secret)}`;
  const LOCKED = [403, { error: 'Unlock Vault first' }];
  let sidecar;

  // The real scorer, with a sidecar that answers by file name.
  const facesIn = {};
  const answering = {
    detectFaces: async (file) => ({
      ok: true,
      body: { faces: facesIn[path.basename(file)] || [] },
    }),
  };
  const face = (x) => ({ x, y: 200, w: 120, h: 150, score: 0.9 });

  beforeEach(() => {
    sidecar = answering;
    for (const name of Object.keys(facesIn)) delete facesIn[name];
  });

  const options = () => ({
    ...indexer,
    facesBuildIndex: indexer.buildIndex,
    facesStatus: indexer.getStatus,
    mediaDataDir: media,
    mediaThumbsDir: path.join(root, 'thumbs'),
    scanMediaDir,
    mediaExts: MEDIA_EXTS,
    vaultConfigured: true,
    vaultSessionSecret: secret,
    scoreImage: (file) => scoreImage(file, { sidecar }),
  });
  // A new router has nothing in memory, as after a restart.
  const start = (extra) =>
    express()
      .use(express.json())
      .use(createFaceRoutes({ ...options(), ...extra }));
  const send = async (app, method, target, body, cookie = unlocked) => {
    let pending = request(app)[method](`/similar-shots${target}`);
    if (cookie) pending = pending.set('cookie', cookie);
    const res = await (body ? pending.send(body) : pending);
    return [res.status, res.body];
  };

  async function scan(app) {
    expect((await send(app, 'post', '/scan', {}))[0]).toBe(202);
    for (let attempt = 0; attempt < 1000; attempt++) {
      const [, report] = await send(app, 'get', '');
      if (report.state !== 'running') return report;
      await sleep(10);
    }
    throw new Error('the scan did not finish');
  }
  async function compare(app, name) {
    for (;;) {
      const answer = await send(app, 'post', '/compare', { url: urlOf(name) });
      if (answer[1].state !== 'comparing') return answer;
    }
  }
  const saveBurst = async () => {
    await save('blurred.png', sharp(picture).blur(6));
    await save('sharp.png');
    await save('soft.png', sharp(picture).blur(3));
  };
  const listing = () =>
    fs.readdirSync(media).map((name) => {
      const { size, mtimeMs, ctimeMs } = fs.statSync(path.join(media, name));
      return [name, size, mtimeMs, ctimeMs];
    });

  test('a burst without faces gets a keeper, and every file stays as it was', async () => {
    await saveBurst();
    const before = listing();
    const app = start();
    const report = await scan(app);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0].keeper).toBeUndefined();

    expect(await compare(app, 'blurred.png')).toEqual([
      200,
      {
        state: 'recommended',
        url: urlOf('sharp.png'),
        reason: 'The other 2 photos are clearly less sharp.',
      },
    ]);
    // A suggestion is not a choice.
    expect((await send(app, 'get', ''))[1].groups[0].keeper).toBeUndefined();
    await send(app, 'post', '/keeper', { url: urlOf('soft.png'), keep: true });
    expect(listing()).toEqual(before);
    expect(Object.keys(vaultStore.list())).toHaveLength(0);
  });

  test('a softer group shot with everyone in it wins, and a cut-off face counts', async () => {
    await saveBurst();
    facesIn['sharp.png'] = [face(100), face(WIDTH - 90)];
    facesIn['soft.png'] = [face(100), face(600)];
    facesIn['blurred.png'] = [face(100)];
    const app = start();
    await scan(app);
    expect((await compare(app, 'sharp.png'))[1]).toEqual({
      state: 'recommended',
      url: urlOf('soft.png'),
      reason: 'Of the other photos, 1 shows fewer faces and 1 cuts off more faces.',
    });
  });

  test('the same picture twice is a tie', async () => {
    await save('one.png');
    await save('two.png');
    const app = start();
    await scan(app);
    expect((await compare(app, 'one.png'))[1]).toMatchObject({
      state: 'tie',
      tied: [urlOf('one.png'), urlOf('two.png')],
    });
  });

  test('a choice survives a restart and a new scan with another photo', async () => {
    await saveBurst();
    const app = start();
    await scan(app);
    expect(await send(app, 'post', '/keeper', { url: urlOf('soft.png'), keep: true })).toEqual([
      200,
      { keeper: { url: urlOf('soft.png'), added: 0 } },
    ]);

    const restarted = start();
    expect((await send(restarted, 'get', ''))[1].groups[0].keeper).toEqual({
      url: urlOf('soft.png'),
      added: 0,
    });
    await save('later.png', sharp(picture).blur(1));
    const report = await scan(restarted);
    expect(report.groups[0].files).toHaveLength(4);
    expect(report.groups[0].keeper).toEqual({ url: urlOf('soft.png'), added: 1 });

    expect(
      await send(restarted, 'post', '/keeper', { url: urlOf('soft.png'), keep: false }),
    ).toEqual([200, { keeper: null }]);
    expect((await send(start(), 'get', ''))[1].groups[0].keeper).toBeUndefined();
  });

  test('an unreachable sidecar is neither "no faces" nor a tie', async () => {
    await saveBurst();
    const app = start();
    await scan(app);
    sidecar = { detectFaces: async () => ({ ok: false, error: 'ECONNREFUSED' }) };
    expect(await compare(app, 'sharp.png')).toEqual([
      503,
      { error: 'The photos could not be compared: face detection failed: ECONNREFUSED' },
    ]);
    sidecar = answering;
    expect((await compare(app, 'sharp.png'))[1]).toMatchObject({ state: 'recommended' });
  });

  test('refuses what is not a photo of a scanned group', async () => {
    await saveBurst();
    const app = start();
    const missing = [404, { error: 'This photo is not in the latest similar shots' }];
    expect(await send(app, 'post', '/compare', { url: urlOf('sharp.png') })).toEqual(missing);
    await save('alone.png', sharp(picture).rotate(90).negate());
    await scan(app);
    for (const url of [urlOf('alone.png'), '/etc/passwd', undefined]) {
      expect(await send(app, 'post', '/compare', { url })).toEqual(missing);
      expect(await send(app, 'post', '/keeper', { url, keep: true })).toEqual(missing);
    }
    for (const keep of [undefined, 'yes'])
      expect((await send(app, 'post', '/keeper', { url: urlOf('sharp.png'), keep }))[0]).toBe(400);
  });

  test('a locked Vault reveals no suggestion, count, reason or choice', async () => {
    await saveBurst();
    let scored = 0;
    const app = start({
      scoreImage: (file) => {
        scored++;
        return scoreImage(file, { sidecar });
      },
    });
    await scan(app);
    await compare(app, 'sharp.png');
    await send(app, 'post', '/keeper', { url: urlOf('soft.png'), keep: true });
    scored = 0;
    for (const instance of [app, start()]) {
      for (const url of [urlOf('sharp.png'), urlOf('not-there.png')]) {
        expect(await send(instance, 'post', '/compare', { url }, null)).toEqual(LOCKED);
        for (const keep of [true, false, undefined])
          expect(await send(instance, 'post', '/keeper', { url, keep }, null)).toEqual(LOCKED);
      }
      expect(await send(instance, 'get', '', null, null)).toEqual(LOCKED);
    }
    expect(scored).toBe(0);
    expect((await send(app, 'get', ''))[1].groups[0].keeper).toMatchObject({
      url: urlOf('soft.png'),
    });
  });

  // The live server uses this router, not Express.
  test('works on the Bun router, and without a scorer only the choice is there', async () => {
    await saveBurst();
    await scan(start());
    const post = async (router, target, body) => {
      const res = await router.dispatch(
        new globalThis.Request(`http://localhost/similar-shots${target}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: unlocked },
          body: JSON.stringify(body),
        }),
      );
      return [res.status, res.ok ? await res.json() : null];
    };
    const bun = { routerFactory: createBunRouter, staticFactory: staticDirectory };
    const router = createFaceRoutes({ ...options(), ...bun });
    const url = urlOf('sharp.png');
    expect(await post(router, '/compare', { url })).toEqual([
      200,
      { state: 'comparing', done: 1, total: 3 },
    ]);
    const plain = createFaceRoutes({ ...options(), ...bun, scoreImage: undefined });
    expect((await post(plain, '/compare', { url }))[0]).toBe(404);
    expect(await post(plain, '/keeper', { url, keep: true })).toEqual([
      200,
      { keeper: { url, added: 0 } },
    ]);
  });
});
