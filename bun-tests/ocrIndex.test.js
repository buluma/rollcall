import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createOcrIndex,
  readFramesFromDisk,
  MIN_CONFIDENCE,
  OCR_ROUND_OPTIONS,
} = require('../lib/ocrIndex');
const { runBackfillRound } = require('../lib/clipIndex');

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
    // Photos are one "frame" (the file); videos are frames at 1, 4 and 8 s.
    readFrames = mock(async (absPath, type) => {
      const name = path.basename(absPath);
      return type === 'video'
        ? [1, 4, 8].map((s) => Buffer.from(`${name}@${s}`))
        : [Buffer.from(name)];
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
    });
    expect(ocr.pendingFiles(files)).toHaveLength(3);
  });

  test('prune drops text for files that are gone', async () => {
    const ocr = index();
    await ocr.backfill(files, { pauseMs: 0 });
    expect(ocr.prune(files.slice(0, 1))).toBe(2);
    expect(ocr.textFor('/media-files/clip.mp4')).toBe('');
    expect(store.rows.size).toBe(1);
  });

  test('reads a photo from disk as its own bytes', async () => {
    const photo = path.join(dir, 'sign.jpg');
    await expect(readFramesFromDisk(photo, 'image')).resolves.toEqual([fs.readFileSync(photo)]);
  });

  test('a video ffmpeg cannot read yields no frames rather than throwing', async () => {
    await expect(readFramesFromDisk(path.join(dir, 'clip.mp4'), 'video')).resolves.toEqual([]);
  });

  test('a background round logs in text-search terms', async () => {
    const logger = { info: mock(), warn: mock() };
    const result = await runBackfillRound(index(), files, {
      logger,
      pauseMs: 0,
      ...OCR_ROUND_OPTIONS,
    });

    expect(result).toEqual({ processed: 3, failed: 0, pruned: 0, stoppedEarly: false });
    expect(logger.info).toHaveBeenCalledWith(
      'text search: read 3, failed 0, pruned 0 (3/3 files read, 2 with text)',
    );
  });
});
