import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import sharp from 'sharp';

const require = createRequire(import.meta.url);

// Drawing and measuring pictures is slow on a busy machine; bun's 5 s default is tight.
setDefaultTimeout(30_000);

const WIDTH = 1200;
const HEIGHT = 900;

let dir;
let savedDataDir;
let scoreImage;
let nextFile = 0;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-quality-test-'));
  // Face quality comes from faceIndexer, which opens the SQLite store.
  savedDataDir = process.env.ROLLCALL_DATA_DIR;
  process.env.ROLLCALL_DATA_DIR = path.join(dir, 'data');
  ({ scoreImage } = require('../lib/imageQuality'));
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
  else process.env.ROLLCALL_DATA_DIR = savedDataDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

function randomNumbers(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

/** A plain sky over a finely detailed ground, drawn at any size without resampling. */
function scene(width = WIDTH) {
  const random = randomNumbers(7);
  const shapes = Array.from({ length: 900 }, () => {
    const [x, y, w, h] = [random() * 1200, 450 + random() * 450, random() * 40, random() * 40];
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="hsl(${random() * 360},40%,${20 + random() * 60}%)"/>`;
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width * 0.75}" viewBox="0 0 1200 900">
    <rect width="1200" height="900" fill="#8a9099"/>${shapes.join('')}</svg>`;
  return sharp(Buffer.from(svg)).removeAlpha();
}

async function addNoise(image, spread) {
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  const random = randomNumbers(3);
  for (let i = 0; i < data.length; i += info.channels) {
    // Three draws added up are close enough to normal sensor noise.
    const shift = (random() + random() + random() - 1.5) * 2 * spread;
    for (let c = 0; c < info.channels; c++)
      data[i + c] = Math.max(0, Math.min(255, Math.round(data[i + c] + shift)));
  }
  const { width, height, channels } = info;
  return sharp(data, { raw: { width, height, channels } });
}

async function save(image) {
  const file = path.join(dir, `${nextFile++}.png`);
  await image.png({ compressionLevel: 1 }).toFile(file);
  return file;
}

const LANDMARKS = [
  [0.3, 0.4],
  [0.7, 0.4],
  [0.5, 0.6],
  [0.35, 0.8],
  [0.65, 0.8],
];

/** A detected face as the sidecar reports it, in pixels of the original picture. */
function faceAt(x, y, w, h, { score = 0.9, landmarks = LANDMARKS } = {}) {
  return { x, y, w, h, score, landmarks: landmarks.map(([lx, ly]) => [x + lx * w, y + ly * h]) };
}

const sidecarWith = (...faces) => ({ detectFaces: async () => ({ ok: true, body: { faces } }) });

const score = async (image, ...faces) =>
  scoreImage(await save(image), { sidecar: sidecarWith(...faces) });

describe('scoreImage', () => {
  test('every component explains its score with what was measured', async () => {
    const result = await score(scene(), faceAt(500, 200, 200, 240));

    expect(result).toEqual({
      width: WIDTH,
      height: HEIGHT,
      sharpness: { score: expect.any(Number), detail: expect.any(Number) },
      exposure: {
        score: expect.any(Number),
        brightness: expect.any(Number),
        shadowsLost: expect.any(Number),
        highlightsLost: expect.any(Number),
      },
      noise: { score: expect.any(Number), level: expect.any(Number) },
      composition: {
        score: expect.any(Number),
        subject: 'faces',
        placement: expect.any(Number),
        clearance: expect.any(Number),
      },
      face: {
        present: true,
        score: expect.any(Number),
        faces: [
          {
            share: expect.any(Number),
            score: expect.any(Number),
            sharpness: expect.any(Number),
            frontalness: expect.any(Number),
            quality: expect.any(Number),
            clearance: expect.any(Number),
          },
        ],
      },
    });
    for (const part of ['sharpness', 'exposure', 'noise', 'composition', 'face']) {
      expect(result[part].score).toBeGreaterThan(0);
      expect(result[part].score).toBeLessThanOrEqual(1);
    }
  });

  test('the same bytes always give the same result', async () => {
    const file = await save(await addNoise(scene(), 8));
    const copy = path.join(dir, 'copy.png');
    fs.copyFileSync(file, copy);
    const sidecar = sidecarWith(faceAt(500, 200, 200, 240));

    const first = await scoreImage(file, { sidecar });

    expect(await scoreImage(file, { sidecar })).toEqual(first);
    expect(await scoreImage(copy, { sidecar })).toEqual(first);
  });

  test('leaves the original untouched', async () => {
    const file = await save(scene());
    const before = { bytes: fs.readFileSync(file), stat: fs.statSync(file) };
    const files = fs.readdirSync(dir);

    await scoreImage(file, { sidecar: sidecarWith() });

    expect(fs.readFileSync(file).equals(before.bytes)).toBe(true);
    expect(fs.statSync(file).mtimeMs).toBe(before.stat.mtimeMs);
    expect(fs.readdirSync(dir)).toEqual(files);
  });

  test('a file that is not an image is an error, and is not sent to the sidecar', async () => {
    const file = path.join(dir, 'broken.jpg');
    fs.writeFileSync(file, 'not an image');
    let asked = false;
    const sidecar = { detectFaces: async () => (asked = true) };

    await expect(scoreImage(file, { sidecar })).rejects.toThrow();
    expect(asked).toBe(false);
  });

  test('pictures with transparency, 16-bit colour or grey only can be scored', async () => {
    const plain = await score(scene());
    const variants = [
      scene().ensureAlpha(),
      scene().toColourspace('rgb16'),
      scene().greyscale().toColourspace('b-w'),
    ];
    for (const variant of variants) {
      const result = await score(variant);
      expect(result.sharpness.score).toBeCloseTo(plain.sharpness.score, 1);
      expect(result.exposure.score).toBeCloseTo(plain.exposure.score, 1);
    }
  });

  test('a picture too small or too narrow to measure still gets a result', async () => {
    for (const [width, height] of [
      [1, 1],
      [2000, 1],
    ]) {
      const image = sharp({ create: { width, height, channels: 3, background: '#808080' } });
      const result = await score(image);
      expect(result.sharpness.score).toBe(0);
      expect(result.composition).toMatchObject({ score: 0, subject: 'none' });
    }
  });
});

describe('sharpness', () => {
  test('falls as blur grows', async () => {
    const scores = [];
    for (const sigma of [0, 1.5, 3, 6]) {
      const image = sigma ? scene().blur(sigma) : scene();
      scores.push((await score(image)).sharpness.score);
    }

    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(scores[0] - scores[1]).toBeGreaterThan(0.05);
    expect(scores[0] - scores[3]).toBeGreaterThan(0.25);
  });

  // Above the scale's top, all finely detailed photos would score the same.
  test('a finely detailed picture still ranks above a slightly softer copy', async () => {
    const crisp = (await score(scene())).sharpness;
    const softer = (await score(scene().blur(0.8))).sharpness;

    expect(crisp.score).toBeLessThan(1);
    expect(softer.score).toBeLessThan(crisp.score);
  });

  test('exposure does not change it', async () => {
    const normal = await score(scene());
    const dark = await score(scene().linear(0.5, 0));

    expect(dark.sharpness.score).toBeCloseTo(normal.sharpness.score, 1);
  });

  // Grain is fine detail too, and would otherwise make the worse photo win.
  test('noise does not make a blurred picture look sharp', async () => {
    const sharpScene = await score(scene());
    const blurred = await score(scene().blur(4));
    const noisy = await score(await addNoise(scene().blur(4), 15));

    expect(noisy.sharpness.score).toBeLessThan(
      (sharpScene.sharpness.score + blurred.sharpness.score) / 2,
    );
  });
});

describe('exposure', () => {
  test('a well exposed picture scores high', async () => {
    const { exposure } = await score(scene());

    expect(exposure.score).toBeGreaterThan(0.9);
    expect(exposure.shadowsLost).toBeLessThan(0.05);
    expect(exposure.highlightsLost).toBeLessThan(0.05);
  });

  test('an underexposed picture scores lower the darker it is', async () => {
    const dim = (await score(scene().linear(0.35, 0))).exposure;
    const dark = (await score(scene().linear(0.1, 0))).exposure;

    expect(dim.score).toBeLessThan(0.8);
    expect(dark.score).toBeLessThan(dim.score / 2);
    expect(dark.brightness).toBeLessThan(dim.brightness);
  });

  test('an overexposed picture scores low and says its highlights are lost', async () => {
    const { exposure } = await score(scene().linear(2.4, 0));

    expect(exposure.score).toBeLessThan(0.4);
    expect(exposure.highlightsLost).toBeGreaterThan(0.5);
  });

  test('all black and all white score zero', async () => {
    for (const background of ['#000', '#fff']) {
      const image = sharp({ create: { width: 200, height: 200, channels: 3, background } });
      expect((await score(image)).exposure.score).toBe(0);
    }
  });
});

describe('noise', () => {
  test('falls as noise grows, and the level follows the noise added', async () => {
    const clean = (await score(scene())).noise;
    const some = (await score(await addNoise(scene(), 5))).noise;
    const lots = (await score(await addNoise(scene(), 15))).noise;

    expect(clean.score).toBeGreaterThan(0.95);
    expect(some.score).toBeLessThan(clean.score);
    expect(lots.score).toBeLessThan(some.score - 0.2);
    expect(lots.level / some.level).toBeGreaterThan(2);
  });

  test('fine detail is not taken for noise', async () => {
    const plain = sharp({
      create: { width: WIDTH, height: HEIGHT, channels: 3, background: '#808080' },
    });

    const detailed = (await score(scene())).noise.score;
    expect(detailed).toBeCloseTo((await score(plain)).noise.score, 1);
  });
});

describe('face', () => {
  test('a picture without faces is valid, with the face component absent', async () => {
    const result = await score(scene());

    expect(result.face).toEqual({ present: false, score: null, faces: [] });
    expect(result.sharpness.score).toBeGreaterThan(0);
    expect(result.composition).toMatchObject({ subject: 'detail', clearance: null });
  });

  // "No faces" and "could not look" must never be mixed up.
  test('a sidecar that fails or answers nonsense is an error, not a picture without faces', async () => {
    const file = await save(scene());
    const failing = { detectFaces: async () => ({ ok: false, error: 'timeout' }) };
    const nonsense = { detectFaces: async () => ({ ok: true, body: {} }) };

    await expect(scoreImage(file, { sidecar: failing })).rejects.toThrow(
      'face detection failed: timeout',
    );
    await expect(scoreImage(file, { sidecar: nonsense })).rejects.toThrow('face detection failed');
  });

  test('asks for boxes only, since embeddings are not needed', async () => {
    const calls = [];
    const file = await save(scene());
    const detectFaces = async (...args) => {
      calls.push(args);
      return { ok: true, body: { faces: [] } };
    };

    await scoreImage(file, { sidecar: { detectFaces } });

    expect(calls).toEqual([[file, { embed: false }]]);
  });

  test('each face says how much room it has to the edge', async () => {
    const result = await score(
      scene(),
      faceAt(500, 200, 200, 240),
      faceAt(WIDTH - 90, 300, 100, 120),
      faceAt(4, 300, 80, 80),
    );
    const clearances = result.face.faces.map(({ clearance }) => clearance);
    expect(clearances.slice(0, 2)).toEqual([1, 0]);
    expect(clearances[2]).toBeCloseTo(0.5);
  });

  test('a turned head scores lower than a frontal one', async () => {
    const turned = LANDMARKS.map((point, i) => (i === 2 ? [0.68, 0.6] : point));
    const box = [500, 500, 200, 240];

    const frontal = (await score(scene(), faceAt(...box))).face;
    const profile = (await score(scene(), faceAt(...box, { landmarks: turned }))).face;

    expect(profile.faces[0].frontalness).toBeLessThan(frontal.faces[0].frontalness);
    expect(profile.score).toBeLessThan(frontal.score);
  });

  test('a blurred face scores lower', async () => {
    const face = faceAt(500, 500, 200, 240);

    expect((await score(scene().blur(5), face)).face.score).toBeLessThan(
      (await score(scene(), face)).face.score,
    );
  });

  test('lists every face, largest first, and small bystanders hardly count', async () => {
    const main = faceAt(300, 450, 300, 360);
    const bystander = faceAt(1000, 500, 30, 36, { score: 0.3 });

    const alone = (await score(scene(), main)).face;
    const both = (await score(scene(), bystander, main)).face;

    expect(both.faces).toHaveLength(2);
    expect(both.faces[0]).toEqual(alone.faces[0]);
    expect(both.faces[0].share).toBeCloseTo((300 * 360) / (WIDTH * HEIGHT), 3);
    expect(both.score).toBeCloseTo(alone.score, 1);
  });
});

describe('composition', () => {
  test('a face cut off by the edge scores lower than one with room around it', async () => {
    const whole = (await score(scene(), faceAt(500, 200, 200, 240))).composition;
    const cutOff = (await score(scene(), faceAt(0, 660, 200, 240))).composition;

    expect(whole.clearance).toBe(1);
    expect(cutOff.clearance).toBe(0);
    expect(cutOff.placement).toBeLessThan(whole.placement);
    expect(cutOff.score).toBeLessThan(whole.score / 2);
  });

  test('without faces, detail squeezed into a corner scores lower than in the middle', async () => {
    const detail = await scene().extract({ left: 0, top: 600, width: 300, height: 300 }).toBuffer();
    const at = (left, top) =>
      sharp({
        create: { width: WIDTH, height: HEIGHT, channels: 3, background: '#8a9099' },
      }).composite([{ input: detail, left, top }]);

    const middle = (await score(at(450, 300))).composition;
    const corner = (await score(at(0, 0))).composition;

    expect(middle).toMatchObject({ subject: 'detail', clearance: null });
    expect(corner.score).toBeLessThan(middle.score - 0.3);
  });

  test('a flat picture has no subject', async () => {
    const image = sharp({
      create: { width: 400, height: 300, channels: 3, background: '#777777' },
    });

    expect((await score(image)).composition).toEqual({
      score: 0,
      subject: 'none',
      placement: null,
      clearance: null,
    });
  });
});

describe('differing resolutions', () => {
  const PARTS = ['sharpness', 'exposure', 'noise', 'composition', 'face'];
  const faceFor = (width) => {
    const scale = width / WIDTH;
    return faceAt(500 * scale, 500 * scale, 200 * scale, 240 * scale);
  };

  test('the same scene scores the same at any size that holds enough detail', async () => {
    const [small, large] = [
      await score(scene(1200), faceFor(1200)),
      await score(scene(2400), faceFor(2400)),
    ];

    expect(large).toMatchObject({ width: 2400, height: 1800 });
    for (const part of PARTS) {
      expect(Math.abs(large[part].score - small[part].score)).toBeLessThan(0.05);
    }
  });

  test('a small copy is less sharp, not sharper, than its original', async () => {
    const original = await score(scene(2400));
    const small = await score(scene(2400).resize(300));

    expect(small.sharpness.score).toBeLessThan(original.sharpness.score - 0.1);
  });

  test('a small sharp photo beats a large one that is badly blurred', async () => {
    const small = await score(scene(1200));
    const large = await score(scene(2400).blur(10));

    expect(small.sharpness.score).toBeGreaterThan(large.sharpness.score + 0.1);
  });

  // Phones store a portrait on its side with a tag; the sidecar follows the tag.
  test('a photo stored on its side scores like the upright one', async () => {
    const face = faceFor(1200);
    const upright = await score(scene(), face);
    const file = path.join(dir, 'sideways.png');
    await scene().rotate(-90).withMetadata({ orientation: 6 }).png().toFile(file);

    const sideways = await scoreImage(file, { sidecar: sidecarWith(face) });

    expect(sideways).toMatchObject({ width: WIDTH, height: HEIGHT });
    for (const part of PARTS) expect(sideways[part].score).toBeCloseTo(upright[part].score, 2);
  });
});

describe('portrait selection', () => {
  test('prefers detail, usable exposure and a centered nose independently', async () => {
    const { scorePortrait } = require('../lib/imageQuality');
    const face = {
      x: 0,
      y: 120,
      w: 240,
      h: 120,
      score: 0.9,
      landmarks: [
        [50, 150],
        [190, 150],
        [120, 175],
      ],
    };
    const score = async (image, data = face) => scorePortrait(await image.jpeg().toBuffer(), data);
    const good = await score(scene(320));
    expect(good).toBeGreaterThan(await score(scene(320).blur(5)));
    expect(good).toBeGreaterThan(await score(scene(320).linear(0.05, 0)));
    expect(good).toBeGreaterThan(await score(scene(320).linear(0.05, 242)));
    expect(good).toBeGreaterThan(
      await score(scene(320), {
        ...face,
        landmarks: [
          [50, 150],
          [190, 150],
          [185, 175],
        ],
      }),
    );
    expect(await score(scene(320), { ...face, landmarks: undefined })).toBeGreaterThan(0);
  });

  test('square framing leaves more room above the face and stays in bounds', () => {
    const { cropBox } = require('../lib/faceIndexer')._private;
    const box = cropBox({ x: 150, y: 150, w: 80, h: 100 }, 400, 400);
    expect(box.w).toBe(box.h);
    expect(150 - box.y).toBeGreaterThan(box.y + box.h - 250);
    expect(cropBox({ x: 310, y: 320, w: 80, h: 80 }, 400, 400)).toEqual({
      x: 256,
      y: 256,
      w: 144,
      h: 144,
    });
  });
});
