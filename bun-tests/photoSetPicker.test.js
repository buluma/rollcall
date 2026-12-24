/* global AbortController */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const videoTest =
  spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
    ? test
    : test.skip;

// Real ffmpeg runs are slow on a busy machine; bun's 5 s default is tight.
const FFMPEG_TEST_TIMEOUT_MS = 30_000;

let dir;
let picker;
let savedDataDir;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-photo-test-'));
  // The picker shares dedupScanner's image hash, which opens the SQLite store.
  savedDataDir = process.env.ROLLCALL_DATA_DIR;
  process.env.ROLLCALL_DATA_DIR = path.join(dir, 'data');
  picker = require('../lib/photoSetPicker');
});

afterAll(() => {
  if (savedDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
  else process.env.ROLLCALL_DATA_DIR = savedDataDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

function checkerboard(size, low, high) {
  return Uint8Array.from({ length: size * size }, (_, i) =>
    (((i % size) >> 3) + ((i / size) >> 3)) % 2 ? high : low,
  );
}

describe('measureSharpness', () => {
  test('a blurred copy scores lower than the original', async () => {
    const size = 64;
    const original = checkerboard(size, 40, 200);
    const blurred = await sharp(original, { raw: { width: size, height: size, channels: 1 } })
      .blur(3)
      .greyscale()
      .raw()
      .toBuffer();

    expect(picker.measureSharpness(blurred, size, size)).toBeLessThan(
      picker.measureSharpness(original, size, size) / 2,
    );
  });

  // Motion smears one direction and leaves the streaks crisp in the other.
  test('a picture smeared in one direction scores far lower', () => {
    const size = 64;
    const original = checkerboard(size, 40, 200);
    const smeared = original.map((_, i) => {
      let sum = 0;
      for (let row = 0; row < 16; row++) sum += original[(i + row * size) % original.length];
      return sum / 16;
    });
    // Keep some detail across the smear, as real streaks do.
    for (let i = 0; i < smeared.length; i++) if (i % 8 === 0) smeared[i] = 200;

    expect(picker.measureSharpness(smeared, size, size)).toBeLessThan(
      picker.measureSharpness(original, size, size) / 10,
    );
  });

  // Webcam auto-exposure must not make the same picture look sharper.
  test('a darker, flatter exposure of the same picture scores the same', () => {
    const bright = picker.measureSharpness(checkerboard(64, 40, 240), 64, 64);
    const dark = picker.measureSharpness(checkerboard(64, 20, 120), 64, 64);

    expect(dark).toBeCloseTo(bright, 5);
  });

  test('a flat picture scores zero', () => {
    expect(picker.measureSharpness(new Uint8Array(64).fill(90), 8, 8)).toBe(0);
  });
});

describe('measureFrontalness', () => {
  const mouth = [
    [35, 80],
    [65, 80],
  ];

  test('a nose centred between the eyes is fully frontal', () => {
    expect(picker.measureFrontalness([[30, 40], [70, 40], [50, 60], ...mouth])).toBeCloseTo(1, 5);
  });

  test('a turned head scores lower and a profile scores zero', () => {
    const turned = picker.measureFrontalness([[30, 40], [70, 40], [60, 60], ...mouth]);

    expect(turned).toBeCloseTo(0.5, 5);
    expect(picker.measureFrontalness([[30, 40], [70, 40], [75, 60], ...mouth])).toBe(0);
  });

  test('a tilted but frontal head is still frontal', () => {
    expect(picker.measureFrontalness([[30, 30], [30, 70], [10, 50], ...mouth])).toBeCloseTo(1, 5);
  });

  test('missing landmarks score zero', () => {
    expect(picker.measureFrontalness(undefined)).toBe(0);
    expect(picker.measureFrontalness([])).toBe(0);
  });
});

describe('groupLooks', () => {
  const at = (degrees) => {
    const angle = (degrees * Math.PI) / 180;
    return [Math.cos(angle), Math.sin(angle)];
  };

  test('puts similar pictures together, however far apart they are in the video', () => {
    const shots = [0, 60, 3, 63, 5].map((degrees, sec) => ({ sec, embedding: at(degrees) }));

    const looks = picker.groupLooks(shots, 0.9);

    expect(looks.map((look) => look.map((shot) => shot.sec).sort())).toEqual([
      [0, 2, 4],
      [1, 3],
    ]);
  });

  // Average linkage: a slow turn must not chain front and back into one look.
  test('a gradual turn does not join its two ends', () => {
    const shots = Array.from({ length: 19 }, (_, i) => ({ sec: i, embedding: at(i * 10) }));

    const looks = picker.groupLooks(shots, 0.9);

    const lookOf = (sec) => looks.findIndex((look) => look.some((shot) => shot.sec === sec));
    expect(lookOf(0)).not.toBe(lookOf(18));
  });
});

describe('scoreLook', () => {
  const face = { sharpness: 1, frontalness: 1, quality: 0.9 };

  test('drops shots far blurrier than the rest of the look', () => {
    const look = [1, 0.9, 1.1, 0.2].map((sharpness, sec) => ({ sec, sharpness, face: null }));

    expect(picker.scoreLook(look).map((shot) => shot.sec)).toEqual([2, 0, 1]);
  });

  test('drops a smeared face even when the rest of the picture is sharp', () => {
    const look = [1, 1.1, 0.2].map((sharpness, sec) => ({
      sec,
      sharpness: sec === 2 ? 2 : 1,
      face: { ...face, sharpness },
    }));

    expect(picker.scoreLook(look).map((shot) => shot.sec)).toEqual([1, 0]);
  });

  test('within a look, a clear face beats an equally sharp shot without one', () => {
    const look = [
      { sec: 0, sharpness: 1, face: null },
      { sec: 1, sharpness: 1, face },
    ];

    expect(picker.scoreLook(look).map((shot) => shot.sec)).toEqual([1, 0]);
  });
});

describe('selectPhotos', () => {
  const shot = (sec, hash) => ({ sec, hash });
  const A = '0000000000000000';
  const B = 'ffffffff00000000';
  const C = '00000000ffffffff';

  test('takes the best of every look before a second photo of any', () => {
    const portraits = [shot(1, A), shot(2, B), shot(3, C)];
    const backViews = [shot(9, A), shot(8, B)];

    const picks = picker.selectPhotos([portraits, backViews], { count: 2, minDistance: 6 });

    expect(picks.map((pick) => pick.sec)).toEqual([1, 9]);
  });

  test('starts with the longest-held look when there is no room for all', () => {
    const picks = picker.selectPhotos([[shot(1, A)], [shot(5, B), shot(6, C)]], {
      count: 1,
      minDistance: 6,
    });

    expect(picks.map((pick) => pick.sec)).toEqual([5]);
  });

  test('skips near-identical shots of one look and returns video order', () => {
    const look = [shot(7, A), shot(6, '0000000000000001'), shot(2, B)];

    const picks = picker.selectPhotos([look], { count: 10, minDistance: 6 });

    expect(picks.map((pick) => pick.sec)).toEqual([2, 7]);
  });
});

describe('defaultCount', () => {
  test('asks for fewer photos from a short clip, up to 20', () => {
    expect([1, 11, 25, 144, 3600].map(picker.defaultCount)).toEqual([4, 6, 13, 20, 20]);
  });
});

describe('pickPhotos', () => {
  const person = { object: 'person', confidence: 0.9, x: 80, y: 20, w: 160, h: 220 };

  // A stand-in for the face service. Pictures of the two test scenes differ in
  // brightness, which is enough to tell them apart as two looks.
  function sidecar(overrides = {}) {
    return {
      detectFaces: async () => ({ ok: true, faces: [], body: { faces: [] } }),
      detectObjects: async () => ({ ok: true, objects: [person] }),
      embedImage: async (buffer) => {
        const { channels } = await sharp(buffer).stats();
        const blue = channels[2].mean > channels[0].mean;
        return { ok: true, embedding: blue ? [1, 0] : [0, 1] };
      },
      ...overrides,
    };
  }

  // Three seconds each of two still scenes: orange-toned, then blue-toned.
  function writeTwoScenes(file) {
    const scene = (tint) =>
      `testsrc=duration=0.1:size=320x240:rate=10,hue=s=0,colorchannelmixer=${tint},tpad=stop_mode=clone:stop_duration=2.9`;
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      scene('rr=1:gg=0.6:bb=0.3'),
      '-f',
      'lavfi',
      '-i',
      scene('rr=0.3:gg=0.6:bb=1'),
      '-filter_complex',
      '[0:v]format=yuv420p,setsar=1[a];[1:v]format=yuv420p,setsar=1[b];[a][b]concat=n=2:v=1',
      '-pix_fmt',
      'yuv420p',
      file,
    ]);
  }

  videoTest(
    'keeps the look without a face next to the one with a face',
    async () => {
      const video = path.join(dir, 'looks.mp4');
      const outDir = path.join(dir, 'looks');
      writeTwoScenes(video);
      const face = {
        x: 100,
        y: 60,
        w: 100,
        h: 120,
        score: 0.9,
        landmarks: [
          [125, 100],
          [175, 100],
          [150, 125],
          [130, 150],
          [170, 150],
        ],
      };
      const detectFaces = async (file) => {
        const { channels } = await sharp(file).stats();
        const faces = channels[2].mean > channels[0].mean ? [] : [face];
        return { ok: true, faces, body: { faces } };
      };

      const result = await picker.pickPhotos(video, outDir, {
        count: 2,
        sidecar: sidecar({ detectFaces }),
      });

      expect(result).toMatchObject({ candidates: 12, withPerson: 12, looks: 2 });
      expect(result.photos.map((photo) => photo.hasFace)).toEqual([true, false]);
      expect(fs.readdirSync(outDir).sort()).toEqual(
        result.photos.map((photo) => path.basename(photo.path)),
      );
      expect(await sharp(result.photos[0].path).metadata()).toMatchObject({
        format: 'jpeg',
        width: 320,
        height: 240,
      });
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'leaves out shots without a person, unless there is nothing else',
    async () => {
      const video = path.join(dir, 'empty.mp4');
      writeTwoScenes(video);
      let calls = 0;
      // Moments are checked in video order: only the first six show a person.
      const detectObjects = async () => ({ ok: true, objects: ++calls <= 6 ? [person] : [] });

      const some = await picker.pickPhotos(video, path.join(dir, 'some'), {
        sidecar: sidecar({ detectObjects }),
      });
      const none = await picker.pickPhotos(video, path.join(dir, 'none'), {
        sidecar: sidecar({ detectObjects: async () => ({ ok: true, objects: [] }) }),
      });

      expect(some.withPerson).toBe(6);
      expect(some.photos.every((photo) => photo.sec < 3)).toBe(true);
      expect(none.withPerson).toBe(0);
      expect(none.photos).toHaveLength(2);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  for (const [method, message] of [
    ['detectFaces', 'face detection failed: timeout'],
    ['detectObjects', 'person detection failed: timeout'],
    ['embedImage', 'image comparison failed: timeout'],
  ]) {
    videoTest(
      `a ${method} failure is an error and leaves nothing behind`,
      async () => {
        const video = path.join(dir, `${method}.mp4`);
        const outDir = path.join(dir, method);
        writeTwoScenes(video);
        const failing = sidecar({ [method]: async () => ({ ok: false, error: 'timeout' }) });

        await expect(picker.pickPhotos(video, outDir, { sidecar: failing })).rejects.toThrow(
          message,
        );
        expect(fs.existsSync(outDir)).toBe(false);
      },
      FFMPEG_TEST_TIMEOUT_MS,
    );
  }

  videoTest(
    'stops when cancelled and leaves nothing behind',
    async () => {
      const video = path.join(dir, 'cancel.mp4');
      const outDir = path.join(dir, 'cancel');
      writeTwoScenes(video);
      const controller = new AbortController();
      const seen = [];

      await expect(
        picker.pickPhotos(video, outDir, {
          sidecar: sidecar(),
          signal: controller.signal,
          onProgress: ({ done }) => {
            seen.push(done);
            if (done === 2) controller.abort();
          },
        }),
      ).rejects.toThrow('aborted');
      expect(seen).toEqual([1, 2]);
      expect(fs.existsSync(outDir)).toBe(false);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  test('never writes into a folder that already has files', async () => {
    const outDir = path.join(dir, 'used');
    fs.mkdirSync(outDir);
    fs.writeFileSync(path.join(outDir, 'keep.txt'), 'mine');

    await expect(
      picker.pickPhotos(path.join(dir, 'any.mp4'), outDir, { sidecar: sidecar() }),
    ).rejects.toThrow('not empty');
    expect(fs.readdirSync(outDir)).toEqual(['keep.txt']);
  });

  videoTest('an unreadable video is an error', async () => {
    const video = path.join(dir, 'broken.mp4');
    fs.writeFileSync(video, 'not a video');

    await expect(
      picker.pickPhotos(video, path.join(dir, 'broken'), { sidecar: sidecar() }),
    ).rejects.toThrow('ffprobe failed');
  });
});
