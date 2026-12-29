/* global AbortController, setTimeout */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const {
  LOOK_BYTES,
  MAX_SCENE_SIMILARITY,
  sceneLimit,
  chooseDistinct,
  dropRepeats,
  readSceneFrame,
  pickSceneFrames,
} = require('../lib/sceneFrames');

const videoTest = spawnSync('ffmpeg', ['-version']).status === 0 ? test : test.skip;
// Real ffmpeg runs are slow on a busy machine; bun's 5 s default is tight.
const FFMPEG_TEST_TIMEOUT_MS = 30_000;

let dir;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-scene-test-'));
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const COLORS = ['red', 'blue', 'white', 'green', 'black', 'yellow'];
const RGB = {
  red: [255, 0, 0],
  blue: [0, 0, 255],
  white: [255, 255, 255],
  green: [0, 128, 0],
  black: [0, 0, 0],
  yellow: [255, 255, 0],
};

// One plain color per scene, `seconds` long each, with a keyframe every `keyframeEvery` seconds.
function writeClip(name, colors, seconds, { keyframeEvery = 1, fade = 0 } = {}) {
  const file = path.join(dir, name);
  const inputs = colors.flatMap((color) => [
    ...['-f', 'lavfi', '-i', `color=${color}:s=96x160:r=10:d=${seconds}`],
  ]);
  let filter = `${colors.map((_, i) => `[${i}]`).join('')}concat=n=${colors.length}[v]`;
  if (fade) {
    const steps = colors.slice(1).map((_, i) => {
      const from = i ? `[x${i}]` : '[0]';
      const to = i === colors.length - 2 ? '[v]' : `[x${i + 1}]`;
      const offset = (seconds - fade) * (i + 1);
      return `${from}[${i + 1}]xfade=duration=${fade}:offset=${offset}${to}`;
    });
    filter = steps.join(';');
  }
  const gop = String(keyframeEvery * 10);
  execFileSync('ffmpeg', [
    ...['-loglevel', 'error', '-y', ...inputs, '-filter_complex', filter, '-map', '[v]'],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', gop, '-keyint_min', gop],
    ...['-sc_threshold', '0', file],
  ]);
  return file;
}

async function colorOf(image) {
  const { data } = await sharp(image).resize(1, 1).raw().toBuffer({ resolveWithObject: true });
  const distance = (name) => RGB[name].reduce((sum, v, i) => sum + Math.abs(v - data[i]), 0);
  return Object.keys(RGB).reduce((a, b) => (distance(b) < distance(a) ? b : a));
}

const colorsOf = (frames) => Promise.all(frames.map(({ image }) => colorOf(image)));
const flat = (value) => new Uint8Array(LOOK_BYTES).fill(value);

describe('sceneLimit', () => {
  test.each([
    [0, 0],
    [undefined, 0],
    [60, 0],
    [60.1, 8],
    [600, 8],
    [601, 12],
    [4823, 12],
  ])('a video of %p seconds gets %p extra pictures', (seconds, limit) => {
    expect(sceneLimit(seconds)).toBe(limit);
  });
});

describe('chooseDistinct', () => {
  const looks = [0, 1, 100, 101, 250].map((value, i) => ({ t: i * 10, look: flat(value) }));

  test('takes the least similar picture first and never the thumbnail moment or a repeat', () => {
    expect(chooseDistinct(looks, { startAt: 1, limit: 8 }).map(({ t }) => t)).toEqual([40, 30]);
  });

  test('stops at the limit', () => {
    expect(chooseDistinct(looks, { startAt: 1, limit: 1 }).map(({ t }) => t)).toEqual([40]);
  });

  test('has nothing to choose without pictures', () => {
    expect(chooseDistinct([], { startAt: 1, limit: 8 })).toEqual([]);
  });
});

describe('dropRepeats', () => {
  const at = (similarity) => Float32Array.from([similarity, Math.sqrt(1 - similarity ** 2)]);

  test('drops pictures like the thumbnail or like one already kept', () => {
    const thumbnail = at(1);
    const frames = [
      { t: 5, vector: at(0.2) },
      { t: 9, vector: at(0.21) },
      { t: 12, vector: at(MAX_SCENE_SIMILARITY + 0.01) },
      { t: 20, vector: at(MAX_SCENE_SIMILARITY - 0.01) },
    ];
    expect(dropRepeats(frames, thumbnail).map(({ t }) => t)).toEqual([5, 20]);
  });
});

describe('pickSceneFrames', () => {
  videoTest(
    'finds each cut scene once, with its time, and leaves out the thumbnail scene',
    async () => {
      const file = writeClip('cuts.mp4', [...COLORS, ...COLORS], 2);
      const frames = await pickSceneFrames(file, { duration: 24, limit: 8 });

      // The thumbnail is taken 10% in, at 2.4 s: blue.
      expect((await colorsOf(frames)).sort()).toEqual(['black', 'green', 'red', 'white', 'yellow']);
      for (const { t, image } of frames) {
        expect(await colorOf(image)).toBe(COLORS[Math.floor(t / 2) % COLORS.length]);
        expect(await sharp(image).metadata()).toMatchObject({ width: 480, height: 480 });
      }
      expect(frames.map(({ t }) => t)).toEqual(frames.map(({ t }) => t).sort((a, b) => a - b));
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'finds the scenes of a video that fades between them',
    async () => {
      const file = writeClip('fades.mp4', ['red', 'blue', 'white', 'green'], 4, { fade: 1 });
      const colors = await colorsOf(await pickSceneFrames(file, { duration: 13, limit: 8 }));
      for (const color of ['blue', 'white', 'green']) expect(colors).toContain(color);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'keeps to the limit when a video cuts rapidly',
    async () => {
      const colors = Array.from({ length: 24 }, (_, i) => COLORS[i % COLORS.length]);
      const file = writeClip('rapid.mp4', colors, 0.5, { keyframeEvery: 0.5 });
      const frames = await pickSceneFrames(file, { duration: 12, limit: 3 });
      expect(frames).toHaveLength(3);
      expect(new Set(await colorsOf(frames)).size).toBe(3);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'finds nothing in a static video',
    async () => {
      const file = writeClip('static.mp4', ['red'], 8);
      expect(await pickSceneFrames(file, { duration: 8, limit: 8 })).toEqual([]);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'reads evenly spaced frames when there are too few keyframes',
    async () => {
      const file = writeClip('one-keyframe.mp4', COLORS, 2, { keyframeEvery: 100 });
      const colors = await colorsOf(await pickSceneFrames(file, { duration: 12, limit: 8 }));
      expect(new Set(colors)).toEqual(new Set(['blue', 'white', 'green', 'black', 'yellow']));
      expect(colors).toHaveLength(5);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'a file that is not a video is an error without its name, not an empty result',
    async () => {
      const file = path.join(dir, 'private-name.mp4');
      fs.writeFileSync(file, 'not a video');
      const error = await pickSceneFrames(file, { duration: 90, limit: 8 }).catch((err) => err);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).not.toContain('private-name');
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  test('a missing ffmpeg is an error', async () => {
    const saved = process.env.PATH;
    process.env.PATH = dir;
    try {
      await expect(pickSceneFrames('x.mp4', { duration: 90, limit: 8 })).rejects.toThrow('ENOENT');
    } finally {
      process.env.PATH = saved;
    }
  });

  test('cancelling stops the running ffmpeg', async () => {
    const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
    const pidFile = path.join(bin, 'pid');
    // Replaces itself with sleep, so the recorded process is the one to be stopped.
    fs.writeFileSync(
      path.join(bin, 'ffmpeg'),
      `#!/bin/sh\necho $$ > '${pidFile}.part'\n/bin/mv '${pidFile}.part' '${pidFile}'\nexec /bin/sleep 30\n`,
      { mode: 0o755 },
    );
    const saved = process.env.PATH;
    process.env.PATH = bin;
    try {
      const controller = new AbortController();
      const picking = pickSceneFrames('x.mp4', {
        duration: 90,
        limit: 8,
        signal: controller.signal,
      }).catch((err) => err);
      while (!fs.existsSync(pidFile)) await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      expect((await picking).name).toBe('AbortError');
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      const isRunning = () => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 200 && isRunning(); i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(isRunning()).toBe(false);
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe('readSceneFrame', () => {
  videoTest(
    'past the end of the video is an error, not an empty picture',
    async () => {
      const file = writeClip('short.mp4', ['red'], 2);
      await expect(readSceneFrame(file, 60)).rejects.toThrow('ffmpeg: ');
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );
});
