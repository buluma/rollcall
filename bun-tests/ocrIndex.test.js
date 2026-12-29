import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const {
  createOcrIndex,
  readFramesFromDisk,
  MIN_CONFIDENCE,
  OCR_ROUND_OPTIONS,
  roundErrorMessage,
  createOcrStatus,
} = require('../lib/ocrIndex');
const { runBackfillRound } = require('../lib/clipIndex');
const videoTest =
  spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
    ? test
    : test.skip;

// Real ffmpeg runs are slow on a busy machine; bun's 5 s default is tight.
const FFMPEG_TEST_TIMEOUT_MS = 20_000;

// A real H.264 clip of `seconds`, for the ffmpeg-backed frame reader.
function writeClip(file, seconds, extraArgs = []) {
  execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc=duration=${seconds}:size=64x64:rate=10`,
    '-pix_fmt',
    'yuv420p',
    ...extraArgs,
    file,
  ]);
}

// Store rows are plain JSON, so a JSON round trip stands in for a real copy.
const clone = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    set: (ns, value, key) => rows.set(`${ns}/${key}`, clone(value)),
    remove: (ns, key) => rows.delete(`${ns}/${key}`),
    listAll: (ns) =>
      [...rows.entries()].filter(([k]) => k.startsWith(`${ns}/`)).map(([, v]) => clone(v)),
  };
}

describe('ocrIndex', () => {
  let dir;
  let store;
  let sidecar;
  let readFrames;
  // What the fake sidecar "reads" in each frame, keyed by frame buffer text.
  let frameText;
  const files = [
    { url: '/media-files/sign.jpg', type: 'image' },
    { url: '/media-files/clip.mp4', type: 'video' },
    { url: '/media-files/plain.jpg', type: 'image' },
  ];

  function index(overrides = {}) {
    return createOcrIndex({
      store,
      sidecar,
      readFrames,
      resolvePath: (url) => path.join(dir, url.slice('/media-files/'.length)),
      ...overrides,
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-index-'));
    for (const f of files) fs.writeFileSync(path.join(dir, f.url.split('/').pop()), f.url);
    store = memoryStore();
    frameText = {
      'sign.jpg': { text: 'WELCOME TO LAKE ELLIS', confidence: 0.95 },
      'clip.mp4@1': { text: '', confidence: 0 },
      'clip.mp4@4': { text: 'POV: dinner at 7:30', confidence: 0.9 },
      'clip.mp4@8': { text: 'POV: dinner at 7:30', confidence: 0.88 },
      'plain.jpg': { text: '', confidence: 0 },
    };
    // Photos are one "frame" (the file, with no time); videos are frames at 1, 4 and 8 s.
    readFrames = mock(async (absPath, type) => {
      const name = path.basename(absPath);
      return type === 'video'
        ? [1, 4, 8].map((s) => ({ seconds: s, image: Buffer.from(`${name}@${s}`) }))
        : [{ seconds: null, image: Buffer.from(name) }];
    });
    sidecar = {
      ocrImage: mock(async (buf) => ({ ok: true, lines: 1, ...frameText[buf.toString()] })),
    };
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('reads every file once, keeping distinct text across video frames', async () => {
    const ocr = index();

    expect(await ocr.backfill(files, { pauseMs: 0 })).toEqual({
      processed: 3,
      failed: 0,
      stoppedEarly: false,
      lastError: undefined,
      remaining: 0,
      setAside: 0,
    });
    expect(ocr.textFor('/media-files/sign.jpg')).toBe('WELCOME TO LAKE ELLIS');
    expect(ocr.textFor('/media-files/clip.mp4')).toBe('POV: dinner at 7:30');
    expect(ocr.textFor('/media-files/plain.jpg')).toBe('');
    expect(ocr.status(files)).toEqual({ total: 3, processed: 3, withText: 2 });
    expect(sidecar.ocrImage).toHaveBeenCalledTimes(5);
  });

  test('drops low-confidence text', async () => {
    frameText['sign.jpg'] = { text: '{ : / |', confidence: MIN_CONFIDENCE - 0.01 };
    const ocr = index();
    await ocr.backfill(files.slice(0, 1), { pauseMs: 0 });
    expect(ocr.textFor('/media-files/sign.jpg')).toBe('');
  });

  test('results persist in the store and changed files are re-read', async () => {
    await index().backfill(files, { pauseMs: 0 });
    const reloaded = index();
    expect(reloaded.pendingFiles(files)).toEqual([]);
    expect(reloaded.textFor('/media-files/sign.jpg')).toBe('WELCOME TO LAKE ELLIS');

    fs.writeFileSync(path.join(dir, 'sign.jpg'), 'a different, longer body');
    expect(reloaded.pendingFiles(files).map((f) => f.url)).toEqual(['/media-files/sign.jpg']);
  });

  test('an undecodable file is stored as empty instead of retried forever', async () => {
    sidecar.ocrImage.mockResolvedValue({ ok: false, error: 'image_decode_failed', status: 415 });
    const ocr = index();

    const result = await ocr.backfill(files.slice(2), { pauseMs: 0 });

    expect(result.processed).toBe(1);
    expect(ocr.pendingFiles(files.slice(2))).toEqual([]);
    expect(ocr.textFor('/media-files/plain.jpg')).toBe('');
  });

  test('a video with no readable frames is stored as empty', async () => {
    readFrames.mockResolvedValue([]);
    const ocr = index();
    await ocr.backfill(files.slice(1, 2), { pauseMs: 0 });
    expect(ocr.pendingFiles(files.slice(1, 2))).toEqual([]);
  });

  test('a sidecar outage fails the file so it is retried, and stops after repeats', async () => {
    sidecar.ocrImage.mockResolvedValue({ ok: false, error: 'vision_ocr_not_ready', status: 503 });
    const ocr = index();

    const result = await ocr.backfill(files, { pauseMs: 0, maxConsecutiveFailures: 2 });

    expect(result).toEqual({
      processed: 0,
      failed: 2,
      stoppedEarly: true,
      lastError: 'vision_ocr_not_ready',
      lastSidecarError: 'vision_ocr_not_ready',
      remaining: 3,
      setAside: 0,
    });
    expect(ocr.pendingFiles(files)).toHaveLength(3);
  });

  test('files the sidecar keeps failing on go last, and are read once it can', async () => {
    const working = sidecar.ocrImage.getMockImplementation();
    sidecar.ocrImage.mockImplementation(async (buf) =>
      buf.toString() === 'sign.jpg'
        ? { ok: false, error: 'vision_ocr_failed', status: 500 }
        : working(buf),
    );
    const ocr = index();
    const round = () => ocr.backfill(files, { pauseMs: 0, maxConsecutiveFailures: 1 });
    // The first file ends the round before the others get a turn.
    expect(await round()).toMatchObject({ processed: 0, failed: 1, remaining: 3 });
    expect(await round()).toMatchObject({ processed: 2, failed: 1, remaining: 1 });
    expect(await round()).toMatchObject({ processed: 0, failed: 1, remaining: 1 });

    sidecar.ocrImage.mockImplementation(working);
    expect(await round()).toMatchObject({ processed: 1, failed: 0, remaining: 0 });
    expect(ocr.textFor('/media-files/sign.jpg')).toBe('WELCOME TO LAKE ELLIS');
  });

  test('a sidecar failure is still reported when a local failure comes after it', async () => {
    sidecar.ocrImage.mockResolvedValue({ ok: false, error: 'vision_ocr_not_ready', status: 503 });
    readFrames.mockImplementation(async (absPath) => {
      if (path.basename(absPath) === 'plain.jpg') throw new Error('EIO');
      return [Buffer.from('sign.jpg')];
    });

    const result = await runBackfillRound(index(), files, { pauseMs: 0, ...OCR_ROUND_OPTIONS });

    expect(result.lastError).toBe('read_failed:EIO');
    expect(result.lastSidecarError).toBe('vision_ocr_not_ready');
    expect(roundErrorMessage(result)).toBe('OCR service request failed');
  });

  test('prune drops text for files that are gone', async () => {
    const ocr = index();
    await ocr.backfill(files, { pauseMs: 0 });
    expect(ocr.prune(files.slice(0, 1))).toBe(2);
    expect(ocr.textFor('/media-files/clip.mp4')).toBe('');
    expect(store.rows.size).toBe(1);
  });

  describe('per-frame text for jumping to a match (RC-73)', () => {
    test("a video keeps each frame's text with its time; a photo has no frames", async () => {
      const ocr = index();
      await ocr.backfill(files, { pauseMs: 0 });
      const rows = [...store.rows.values()];
      expect(rows.find((r) => r.url === '/media-files/clip.mp4').frames).toEqual([
        { t: 4, text: 'POV: dinner at 7:30' },
        { t: 8, text: 'POV: dinner at 7:30' },
      ]);
      expect(rows.find((r) => r.url === '/media-files/sign.jpg').frames).toBeUndefined();
    });

    test('matchFor gives the first frame that shows the text, with a snippet', async () => {
      const ocr = index();
      await ocr.backfill(files, { pauseMs: 0 });
      expect(ocr.matchFor('/media-files/clip.mp4', 'dinner')).toEqual({
        t: 4,
        snippet: 'POV: dinner at 7:30',
      });
      expect(ocr.matchFor('/media-files/sign.jpg', 'lake ellis')).toEqual({
        t: null,
        snippet: 'WELCOME TO LAKE ELLIS',
      });
    });

    test('matchFor is null for no match, no text, unread files or an empty query', async () => {
      const ocr = index();
      await ocr.backfill(files, { pauseMs: 0 });
      expect(ocr.matchFor('/media-files/clip.mp4', 'breakfast')).toBe(null);
      expect(ocr.matchFor('/media-files/plain.jpg', 'dinner')).toBe(null);
      expect(ocr.matchFor('/media-files/unread.mp4', 'dinner')).toBe(null);
      expect(ocr.matchFor('/media-files/clip.mp4', '  ')).toBe(null);
    });

    test('a long text is cut to a window around the match', async () => {
      const words = Array.from({ length: 40 }, (_, i) => `word${i}`);
      words[25] = 'NEEDLE';
      frameText['sign.jpg'] = { text: words.join(' '), confidence: 0.9 };
      const ocr = index();
      await ocr.backfill(files.slice(0, 1), { pauseMs: 0 });

      const { snippet } = ocr.matchFor('/media-files/sign.jpg', 'needle');
      expect(snippet).toContain('NEEDLE');
      expect(snippet.startsWith('…')).toBe(true);
      expect(snippet.endsWith('…')).toBe(true);
      expect(snippet.length).toBeLessThan(words.join(' ').length);
    });

    test('a video read before frame times were kept is re-read; its text stays searchable meanwhile', async () => {
      const ocr = index();
      await ocr.backfill(files, { pauseMs: 0 });
      // An older row: same file state, merged text, no frames.
      for (const [key, row] of store.rows) {
        if (row.url === '/media-files/clip.mp4') store.rows.set(key, { ...row, frames: undefined });
      }
      const reloaded = index();

      expect(reloaded.pendingFiles(files).map((f) => f.url)).toEqual(['/media-files/clip.mp4']);
      expect(reloaded.textFor('/media-files/clip.mp4')).toBe('POV: dinner at 7:30');
      expect(reloaded.matchFor('/media-files/clip.mp4', 'dinner')).toEqual({
        t: null,
        snippet: 'POV: dinner at 7:30',
      });

      await reloaded.backfill(files, { pauseMs: 0 });
      expect(reloaded.matchFor('/media-files/clip.mp4', 'dinner').t).toBe(4);
    });
  });

  test('reads a photo from disk as its own bytes', async () => {
    const photo = path.join(dir, 'sign.jpg');
    await expect(readFramesFromDisk(photo, 'image')).resolves.toEqual([
      { seconds: null, image: fs.readFileSync(photo) },
    ]);
  });

  // RC-61: an ffmpeg error used to read as "no frames", so the file was
  // stored with empty text and never retried.
  test(
    'a video ffmpeg cannot read is an error, not an empty frame list',
    async () => {
      await expect(readFramesFromDisk(path.join(dir, 'clip.mp4'), 'video')).rejects.toThrow();
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  test('a missing ffmpeg fails the video so it is retried, instead of storing it empty', async () => {
    const savedPath = process.env.PATH;
    process.env.PATH = '/nonexistent';
    let result;
    const ocr = index({ readFrames: readFramesFromDisk });
    try {
      result = await ocr.backfill(files.slice(1, 2), { pauseMs: 0 });
    } finally {
      process.env.PATH = savedPath;
    }

    expect(result.processed).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.lastError).toStartWith('read_failed:');
    expect(store.rows.size).toBe(0);
    expect(ocr.pendingFiles(files.slice(1, 2))).toHaveLength(1);
  });

  videoTest(
    'a short clip reads the frames it has and skips seeks past its end',
    async () => {
      const clipPath = path.join(dir, 'short.mp4');
      writeClip(clipPath, 2);

      const frames = await readFramesFromDisk(clipPath, 'video');

      expect(frames).toHaveLength(1);
      expect(frames[0].seconds).toBe(1);
      expect(frames[0].image.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'a short clip is stored normally, not retried',
    async () => {
      writeClip(path.join(dir, 'short.mp4'), 2);
      const short = [{ url: '/media-files/short.mp4', type: 'video' }];
      sidecar.ocrImage.mockResolvedValue({ ok: true, lines: 1, text: 'HI', confidence: 0.9 });
      const ocr = index({ readFrames: readFramesFromDisk });

      expect(await ocr.backfill(short, { pauseMs: 0 })).toEqual({
        processed: 1,
        failed: 0,
        stoppedEarly: false,
        lastError: undefined,
        remaining: 0,
        setAside: 0,
      });
      expect(ocr.textFor('/media-files/short.mp4')).toBe('HI');
      expect(ocr.pendingFiles(short)).toEqual([]);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  videoTest(
    'one failed frame grab fails the video instead of storing partial text',
    async () => {
      // Index up front, data cut off: ffprobe still reports 10 s, but the frame
      // at 8 s is gone, so ffmpeg fails on that seek only.
      const clipPath = path.join(dir, 'cut.mp4');
      writeClip(clipPath, 10, ['-g', '10', '-movflags', '+faststart']);
      const whole = fs.readFileSync(clipPath);
      fs.writeFileSync(clipPath, whole.subarray(0, Math.floor(whole.length * 0.6)));
      const cut = [{ url: '/media-files/cut.mp4', type: 'video' }];
      const ocr = index({ readFrames: readFramesFromDisk });

      const result = await ocr.backfill(cut, { pauseMs: 0 });

      expect(result.failed).toBe(1);
      expect(result.lastError).toStartWith('read_failed:ffmpeg');
      expect(sidecar.ocrImage).not.toHaveBeenCalled();
      expect(store.rows.size).toBe(0);
      expect(ocr.pendingFiles(cut)).toHaveLength(1);
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );

  test.each(['missing', 'empty'])(
    'ffmpeg success fails the video when the frame is %s',
    async (kind) => {
      const outputLog = path.join(dir, 'outputs');
      fs.writeFileSync(
        path.join(dir, 'ffprobe'),
        `#!/bin/sh\nprintf '%s\\n' '{"streams":[{"duration":"10","avg_frame_rate":"10/1"}]}'\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(dir, 'ffmpeg'),
        `#!/bin/sh
log="\${0%/*}/outputs"
seek="$5"
for out do :; done
printf '%s\\n' "$out" >> "$log"
if [ "$seek" != 8 ]; then
  printf '%s' 'clip.mp4@4' > "$out"
else
  ${kind === 'empty' ? ': > "$out"' : ':'}
fi
`,
        { mode: 0o755 },
      );

      const video = files.slice(1, 2);
      sidecar.ocrImage.mockResolvedValue({ ok: true, lines: 1, text: 'HI', confidence: 0.9 });
      const ocr = index({ readFrames: readFramesFromDisk });
      const savedPath = process.env.PATH;
      process.env.PATH = dir;
      let result;
      try {
        result = await ocr.backfill(video, { pauseMs: 0 });
      } finally {
        process.env.PATH = savedPath;
      }

      expect(result.failed).toBe(1);
      expect(result.lastError).toStartWith('read_failed:ffmpeg');
      expect(sidecar.ocrImage).not.toHaveBeenCalled();
      expect(store.rows.size).toBe(0);
      expect(ocr.pendingFiles(video)).toEqual(video);
      const outputs = fs.readFileSync(outputLog, 'utf8').trim().split('\n');
      expect(outputs).toHaveLength(3);
      for (const out of outputs) expect(fs.existsSync(out)).toBe(false);
    },
  );

  test('local read failures at the head do not block the files behind them', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      url: `/media-files/f${i}.jpg`,
      type: 'image',
    }));
    for (const f of many) fs.writeFileSync(path.join(dir, f.url.split('/').pop()), f.url);
    readFrames.mockImplementation(async (absPath) => {
      if (Number(path.basename(absPath).match(/\d+/)[0]) < 5) throw new Error('EIO');
      return [{ seconds: null, image: Buffer.from('plain.jpg') }];
    });
    const ocr = index();

    const result = await ocr.backfill(many, { pauseMs: 0, maxConsecutiveFailures: 5 });

    expect(result).toEqual({
      processed: 5,
      failed: 5,
      stoppedEarly: false,
      lastError: 'read_failed:EIO',
      remaining: 5,
      setAside: 0,
    });
    expect(store.rows.size).toBe(5);
  });

  test('a file that keeps failing locally is set aside until it changes', async () => {
    readFrames.mockRejectedValue(new Error('EIO'));
    const ocr = index();
    const one = files.slice(0, 1);

    for (let round = 0; round < 3; round++) {
      expect(await ocr.backfill(one, { pauseMs: 0 })).toMatchObject({
        failed: 1,
        remaining: round < 2 ? 1 : 0,
        setAside: round < 2 ? 0 : 1,
      });
    }
    expect(await ocr.backfill(one, { pauseMs: 0 })).toMatchObject({
      failed: 0,
      remaining: 0,
      setAside: 1,
    });
    expect(readFrames).toHaveBeenCalledTimes(3);
    expect(ocr.backlog(one)).toEqual({ remaining: 0, setAside: 1 });

    fs.writeFileSync(path.join(dir, 'sign.jpg'), 'a re-downloaded, longer body');
    expect(ocr.backlog(one)).toEqual({ remaining: 1, setAside: 0 });
    expect((await ocr.backfill(one, { pauseMs: 0 })).failed).toBe(1);
  });

  test('a background round logs in text-search terms', async () => {
    const logger = { info: mock(), warn: mock() };
    const result = await runBackfillRound(index(), files, {
      logger,
      pauseMs: 0,
      ...OCR_ROUND_OPTIONS,
    });

    expect(result).toEqual({
      processed: 3,
      failed: 0,
      pruned: 0,
      stoppedEarly: false,
      remaining: 0,
      setAside: 0,
    });
    expect(logger.info).toHaveBeenCalledWith(
      'text search: read 3, failed 0, pruned 0 (3/3 files read, 2 with text)',
    );
  });

  test('roundErrorMessage names a sidecar failure over a local one', () => {
    expect(roundErrorMessage({ failed: 0 })).toBeNull();
    expect(roundErrorMessage({ lastError: 'file_missing' })).toBe('Could not read media');
    expect(roundErrorMessage({ lastError: 'read_failed:EIO' })).toBe('Could not read media');
    expect(
      roundErrorMessage({ lastError: 'read_failed:EIO', lastSidecarError: 'sidecar_unreachable' }),
    ).toBe('OCR service request failed');
  });

  test('OCR status follows a round through to up-to-date', async () => {
    const ocr = index();
    const tracker = createOcrStatus();
    expect(tracker.status).toEqual({ state: 'waiting', lastSuccessAt: null });
    expect(createOcrStatus({ enabled: false }).status.state).toBe('disabled');

    tracker.roundStarted();
    expect(tracker.status.state).toBe('running');
    const round = await runBackfillRound(ocr, files, { pauseMs: 0, ...OCR_ROUND_OPTIONS });
    tracker.roundFinished(round, true);

    expect(tracker.status).toEqual({
      state: 'up-to-date',
      remaining: 0,
      setAside: 0,
      failed: 0,
      partial: false,
      error: null,
      lastSuccessAt: expect.any(String),
    });
  });

  test('a round reports its backlog without statting every file again', async () => {
    const ocr = index();
    const tracker = createOcrStatus();
    await ocr.backfill(files, { pauseMs: 0 });
    fs.writeFileSync(path.join(dir, 'sign.jpg'), 'changed media');
    sidecar.ocrImage.mockResolvedValue({ ok: false, error: 'vision_ocr_not_ready', status: 503 });
    const round = await ocr.backfill(files, { pauseMs: 0 });

    // The CommonJS fs object lib/ocrIndex.js calls, not the ESM import above.
    const cjsFs = require('fs');
    const original = cjsFs.statSync;
    const statSync = mock(original);
    cjsFs.statSync = statSync;
    try {
      tracker.roundFinished(round, true);
    } finally {
      cjsFs.statSync = original;
    }

    expect(statSync).not.toHaveBeenCalled();
    expect(tracker.status).toMatchObject({ state: 'attention', remaining: 1, setAside: 0 });
    expect(ocr.backlog(files)).toEqual({ remaining: 1, setAside: 0 });
  });

  test('a round that throws keeps the last known scan completeness', async () => {
    const tracker = createOcrStatus();
    tracker.roundFinished({ failed: 0, stoppedEarly: false, remaining: 0, setAside: 0 }, false);
    expect(tracker.status.partial).toBe(true);

    tracker.roundFailed();

    expect(tracker.status).toMatchObject({
      state: 'attention',
      remaining: null,
      setAside: null,
      failed: null,
      partial: true,
      error: 'OCR backfill failed',
    });
  });

  test('backlog counts changed files even when they have cached OCR', async () => {
    const ocr = index();
    await ocr.backfill(files, { pauseMs: 0 });
    expect(ocr.backlog(files)).toEqual({ remaining: 0, setAside: 0 });
    fs.writeFileSync(path.join(dir, 'sign.jpg'), 'changed media');
    expect(ocr.backlog(files)).toEqual({ remaining: 1, setAside: 0 });
  });
});
