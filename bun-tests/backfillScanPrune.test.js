import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// The same fs object lib/mediaScanner.js requires, so a spy on it is seen there.
const fs = require('fs');
const { createClipIndex, runBackfillRound } = require('../lib/clipIndex');
const { createOcrIndex, OCR_ROUND_OPTIONS } = require('../lib/ocrIndex');

const CONFIG_MODULES = [
  '../lib/mediaScanner',
  '../lib/mediaMeta',
  '../lib/sqliteStore',
  '../lib/config',
];

// Store rows are plain JSON, so a JSON round trip stands in for a real copy.
const clone = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    set: (ns, value, key) => rows.set(`${ns}/${key}`, clone(value)),
    get: (ns, key) => clone(rows.get(`${ns}/${key}`)),
    remove: (ns, key) => rows.delete(`${ns}/${key}`),
    listAll: (ns) =>
      [...rows.entries()].filter(([k]) => k.startsWith(`${ns}/`)).map(([, v]) => clone(v)),
  };
}

const vector = () => {
  const v = new Float32Array(512).fill(0);
  v[0] = 1;
  return v;
};

// RC-59: the server's background loop scans the media dir and hands the
// result to runBackfillRound, which prunes CLIP vectors and OCR text for
// every file the scan didn't list. A scan that couldn't read part of the
// tree (or the whole root) must not be taken as "those files are gone".
describe('background backfill rounds after a partial media scan', () => {
  let mediaDir;
  let dataDir;
  let origEnv;
  let scanMediaDir;
  let clipStore;
  let ocrStore;
  let clip;
  let ocr;
  let readdirSpy;
  let logger;

  const urls = (store) =>
    [...store.rows.values()].map((row) => row.url).sort((a, b) => a.localeCompare(b));
  const BOTH = ['/media-files/sub/deep.jpg', '/media-files/top.jpg'];

  // Mirrors server.js scheduleBackfill's tick for one index.
  async function round(index, root = mediaDir, roundOptions = {}) {
    const files = [];
    const scanComplete = scanMediaDir(root, root, files);
    return runBackfillRound(index, files, { logger, pauseMs: 0, ...roundOptions, scanComplete });
  }

  async function roundBoth(root) {
    return {
      clip: await round(clip, root),
      ocr: await round(ocr, root, OCR_ROUND_OPTIONS),
    };
  }

  beforeEach(async () => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc59-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc59-data-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    for (const m of CONFIG_MODULES) delete require.cache[require.resolve(m)];
    ({ scanMediaDir } = require('../lib/mediaScanner'));
    logger = { info: mock(), warn: mock() };

    fs.writeFileSync(path.join(mediaDir, 'top.jpg'), 'top');
    fs.mkdirSync(path.join(mediaDir, 'sub'));
    fs.writeFileSync(path.join(mediaDir, 'sub', 'deep.jpg'), 'deep');

    const resolvePath = (url) =>
      path.join(mediaDir, decodeURIComponent(url.slice('/media-files/'.length)));
    clipStore = memoryStore();
    ocrStore = memoryStore();
    clip = createClipIndex({
      store: clipStore,
      resolvePath,
      thumbPath: async (absPath) => absPath,
      sidecar: { embedImage: mock(async () => ({ ok: true, embedding: vector() })) },
    });
    ocr = createOcrIndex({
      store: ocrStore,
      resolvePath,
      readFrames: async (absPath) => [
        { seconds: null, image: Buffer.from(path.basename(absPath)) },
      ],
      sidecar: {
        ocrImage: mock(async (buf) => ({
          ok: true,
          lines: 1,
          text: buf.toString(),
          confidence: 0.9,
        })),
      },
    });

    await roundBoth();
    expect(urls(clipStore)).toEqual(BOTH);
    expect(urls(ocrStore)).toEqual(BOTH);
  });

  afterEach(() => {
    readdirSpy?.mockRestore();
    readdirSpy = null;
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    for (const m of CONFIG_MODULES) delete require.cache[require.resolve(m)];
  });

  // A deterministic EACCES on one directory's readdir rather than
  // chmod(0o000), which root (as in some CI containers) reads straight past.
  function makeUnreadable(dir) {
    const realReaddirSync = fs.readdirSync;
    readdirSpy = spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
      if (target === dir) {
        const err = new Error(`EACCES: permission denied, scandir '${dir}'`);
        err.code = 'EACCES';
        throw err;
      }
      return realReaddirSync(target, ...rest);
    });
  }

  test('an unreadable subdirectory keeps its CLIP and OCR rows', async () => {
    makeUnreadable(path.join(mediaDir, 'sub'));

    const result = await roundBoth();

    expect(result.clip.pruned).toBe(0);
    expect(result.ocr.pruned).toBe(0);
    expect(urls(clipStore)).toEqual(BOTH);
    expect(urls(ocrStore)).toEqual(BOTH);
  });

  test('a missing media root keeps every CLIP and OCR row', async () => {
    const result = await roundBoth(path.join(mediaDir, 'not-mounted'));

    expect(result.clip.pruned).toBe(0);
    expect(result.ocr.pruned).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'clip search: media scan was incomplete; keeping entries for files it did not see',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'text search: media scan was incomplete; keeping entries for files it did not see',
    );
    expect(urls(clipStore)).toEqual(BOTH);
    expect(urls(ocrStore)).toEqual(BOTH);
  });

  test('a complete scan still prunes a file that was really deleted', async () => {
    fs.rmSync(path.join(mediaDir, 'sub', 'deep.jpg'));

    const result = await roundBoth();

    expect(result.clip.pruned).toBe(1);
    expect(result.ocr.pruned).toBe(1);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(urls(clipStore)).toEqual(['/media-files/top.jpg']);
    expect(urls(ocrStore)).toEqual(['/media-files/top.jpg']);
  });
});
