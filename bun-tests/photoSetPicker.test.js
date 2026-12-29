/* global AbortController, Bun, Response, URL */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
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

describe('rankLooks', () => {
  test('puts the longest-held look first and its best shot in front', () => {
    const shots = [
      { sec: 0, sharpness: 1, embedding: [1, 0] },
      { sec: 1, sharpness: 1, embedding: [0, 1] },
      { sec: 2, sharpness: 1.2, embedding: [0, 1] },
    ];

    const looks = picker.rankLooks(shots);

    expect(looks.map((look) => look.map((shot) => shot.sec))).toEqual([[2, 1], [0]]);
  });
});

describe('shortlistShots', () => {
  test('takes distinct shots first, then fills up with the next best', () => {
    const A = '0000000000000000';
    const B = 'ffffffff00000000';
    const look = [A, A, A, B].map((hash, sec) => ({ sec, hash }));

    const secs = (size) => picker.shortlistShots([look], size).map((shot) => shot.sec);

    expect(secs(2)).toEqual([0, 3]);
    expect(secs(3)).toEqual([0, 3, 1]);
    expect(secs(9)).toEqual([0, 3, 1, 2]);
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

  test('starts with the first look when there is no room for all', () => {
    const picks = picker.selectPhotos([[shot(5, B), shot(6, C)], [shot(1, A)]], {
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
      const detectFaces = async (file, opts) => {
        // Making embeddings is most of a slow sidecar's work, and nothing here uses them.
        expect(opts).toEqual({ embed: false });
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

  // Twelve seconds of a counter on the two scenes, with a keyframe every half second.
  function writeKeyframes(file, gop = 5) {
    execFileSync('ffmpeg', [
      ...['-loglevel', 'error', '-y', '-f', 'lavfi'],
      ...['-i', 'testsrc=duration=12:size=320x240:rate=10'],
      ...['-vf', "hue=h='if(lt(t,8),0,180)':s=1", '-pix_fmt', 'yuv420p'],
      ...['-c:v', 'libx264', '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0'],
      file,
    ]);
  }

  videoTest(
    'reads only the most promising moments closely when few photos are wanted',
    async () => {
      const video = path.join(dir, 'keyframes.mp4');
      writeKeyframes(video);
      const progress = [];

      const result = await picker.pickPhotos(video, path.join(dir, 'keyframes'), {
        count: 2,
        minDistance: 0,
        sidecar: sidecar(),
        onProgress: (step) => progress.push(step),
      });

      expect(result).toMatchObject({ candidates: 24, withPerson: 24 });
      expect(result.photos).toHaveLength(2);
      expect(progress).toHaveLength(24 + 10);
      expect(progress.at(-1)).toEqual({ done: 34, total: 34 });
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  // The close look must land on the moment whose keyframe was chosen.
  videoTest(
    'closely reads the moments where the keyframes show a person',
    async () => {
      const video = path.join(dir, 'chosen.mp4');
      writeKeyframes(video);
      let calls = 0;
      // Keyframes 13 to 18 are the seconds from 6 to 9.
      const detectObjects = async () => {
        calls++;
        return { ok: true, objects: calls > 24 || (calls > 12 && calls <= 18) ? [person] : [] };
      };

      const result = await picker.pickPhotos(video, path.join(dir, 'chosen'), {
        count: 2,
        minDistance: 0,
        sidecar: sidecar({ detectObjects }),
      });

      expect(result.withPerson).toBe(6);
      expect(calls).toBe(24 + 6);
      for (const { sec } of result.photos) {
        expect(sec).toBeGreaterThanOrEqual(6);
        expect(sec).toBeLessThan(9.5);
      }
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'keeps a keyframe that shows a face when the sharper frames next to it do not',
    async () => {
      const video = path.join(dir, 'glance.mp4');
      writeKeyframes(video);
      const face = { x: 100, y: 60, w: 100, h: 120, score: 0.9 };
      let calls = 0;
      // Only the 24 keyframes, which are checked first, show a face.
      const detectFaces = async () => {
        const faces = ++calls <= 24 ? [face] : [];
        return { ok: true, faces, body: { faces } };
      };

      const result = await picker.pickPhotos(video, path.join(dir, 'glance'), {
        count: 2,
        minDistance: 0,
        sidecar: sidecar({ detectFaces }),
      });

      expect(calls).toBeGreaterThan(24);
      expect(result.photos.map((photo) => photo.hasFace)).toEqual([true, true]);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'reads every moment closely when the video has too few keyframes',
    async () => {
      const video = path.join(dir, 'sparse.mp4');
      writeKeyframes(video, 60);
      const progress = [];

      const result = await picker.pickPhotos(video, path.join(dir, 'sparse'), {
        count: 2,
        sidecar: sidecar(),
        onProgress: (step) => progress.push(step),
      });

      expect(result.candidates).toBe(24);
      expect(progress.at(-1)).toEqual({ done: 24, total: 24 });
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest('tells a video that cannot be read from other failures', async () => {
    const video = path.join(dir, 'broken.mp4');
    fs.writeFileSync(video, 'not a video');
    const failure = await picker
      .pickPhotos(video, path.join(dir, 'broken'), { sidecar: sidecar() })
      .catch((error) => error);
    expect(failure.message).toStartWith('ffprobe failed: ');
    expect(failure.unreadable).toBe(true);

    // Without ffprobe nothing is known about the video.
    const { PATH } = process.env;
    process.env.PATH = dir;
    const missing = await picker
      .pickPhotos(video, path.join(dir, 'broken'), { sidecar: sidecar() })
      .catch((error) => error);
    process.env.PATH = PATH;
    expect(missing.message).toStartWith('ffprobe failed: ');
    expect(missing.unreadable).toBeUndefined();
  });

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

  // Nothing is passed in here, as on the server: the settings alone decide.
  videoTest(
    'picks photos through the backup sidecar while the main one is away',
    async () => {
      const video = path.join(dir, 'backup.mp4');
      writeTwoScenes(video);
      const paths = new Set();
      const backup = Bun.serve({
        port: 0,
        fetch: (req) => {
          const { pathname } = new URL(req.url);
          paths.add(pathname);
          return Response.json({
            ok: true,
            faces: [],
            objects: [person],
            embedding: Array.from({ length: 512 }, () => 1),
          });
        },
      });
      const away = Bun.serve({ port: 0, fetch: () => new Response() });
      const warn = spyOn(require('../lib/logger'), 'warn').mockImplementation(() => {});
      const config = require('../lib/config');
      const { ROLLCALL_SIDECAR_URL, ROLLCALL_PHOTO_BACKUP_URL } = config;
      config.ROLLCALL_SIDECAR_URL = `http://127.0.0.1:${away.port}`;
      config.ROLLCALL_PHOTO_BACKUP_URL = `http://127.0.0.1:${backup.port}`;
      away.stop(true);
      try {
        const result = await picker.pickPhotos(video, path.join(dir, 'backup'), { count: 1 });

        expect(result.photos).toHaveLength(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect([...paths].sort()).toEqual([
          '/detect',
          '/detect-objects',
          '/embed-image',
          '/health',
        ]);
      } finally {
        Object.assign(config, { ROLLCALL_SIDECAR_URL, ROLLCALL_PHOTO_BACKUP_URL });
        warn.mockRestore();
        backup.stop(true);
      }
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
