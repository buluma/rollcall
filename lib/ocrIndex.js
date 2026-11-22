'use strict';

// Searchable on-screen text (RC-45). Each media file is read once with the
// sidecar's Apple Vision OCR (/ocr-vision): photos at full resolution (small
// text survives better than in a thumbnail), videos as frames at 1, 4 and 8
// seconds, since overlays often appear after the first second (in the RC-44
// probe each of those frames caught text the others missed). The distinct
// confident text is stored per file and matched by the Library's plain
// search alongside captions and names.
//
// Same storage and freshness rules as clipIndex: one json_store row per
// media URL, redone when the file's mtime or size changes, mirrored in
// memory. Files with no text are stored too, so they aren't re-read.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const sqliteStore = require('./sqliteStore');
const faceSidecarClient = require('./faceSidecarClient');

const NAMESPACE = 'ocr-text';
const OCR_VERSION = 1;
// Vision reports a per-line confidence; real overlay text in the probe sat
// at 0.75-1.0, so anything under this is treated as noise.
const MIN_CONFIDENCE = 0.5;
const VIDEO_FRAME_SECONDS = [1, 4, 8];
// Sidecar answers that mean "this image will never decode", not "try later".
const PERMANENT_ERRORS = new Set(['image_decode_failed']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function grabFrame(absPath, seconds) {
  const out = path.join(os.tmpdir(), `rollcall-ocr-${crypto.randomUUID()}.jpg`);
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-y',
        '-ss',
        String(seconds),
        '-i',
        absPath,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        out,
      ],
      { timeout: 30000 },
      () => {
        let buf = null;
        try {
          buf = fs.readFileSync(out);
        } catch {
          // past the end of a short clip, or not decodable: no frame
        }
        fs.rm(out, { force: true }, () => {});
        resolve(buf);
      },
    );
  });
}

// Photos are read as-is; videos as a few frames (fewer for short clips).
async function readFramesFromDisk(absPath, type) {
  if (type !== 'video') return [fs.readFileSync(absPath)];
  const frames = [];
  for (const seconds of VIDEO_FRAME_SECONDS) {
    const frame = await grabFrame(absPath, seconds);
    if (frame?.length) frames.push(frame);
  }
  return frames;
}

/**
 * @param {object} deps
 * @param {(url: string) => string} deps.resolvePath - media URL to absolute path.
 * @param {(absPath: string, type: string) => Promise<Buffer[]>} [deps.readFrames]
 */
function createOcrIndex({
  resolvePath,
  readFrames = readFramesFromDisk,
  store = sqliteStore,
  sidecar = faceSidecarClient,
} = {}) {
  let cache = null;

  function load() {
    if (cache) return cache;
    cache = new Map();
    for (const row of store.listAll(NAMESPACE)) {
      if (row?.version !== OCR_VERSION || typeof row.url !== 'string') continue;
      cache.set(row.url, { mtimeMs: row.mtimeMs, size: row.size, text: row.text || '' });
    }
    return cache;
  }

  function statOf(file) {
    try {
      const st = fs.statSync(resolvePath(file.url));
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }

  function isFresh(file) {
    const entry = load().get(file.url);
    if (!entry) return false;
    const st = statOf(file);
    return Boolean(st) && st.mtimeMs === entry.mtimeMs && st.size === entry.size;
  }

  function textFor(url) {
    return load().get(url)?.text || '';
  }

  function status(files) {
    const entries = load();
    let processed = 0;
    let withText = 0;
    for (const f of files) {
      const entry = entries.get(f.url);
      if (!entry) continue;
      processed++;
      if (entry.text) withText++;
    }
    return { total: files.length, processed, withText };
  }

  function pendingFiles(files) {
    return files.filter((file) => !isFresh(file));
  }

  async function readFile(file) {
    const absPath = resolvePath(file.url);
    const before = statOf(file);
    if (!before) return { ok: false, error: 'file_missing' };
    let frames;
    try {
      frames = await readFrames(absPath, file.type);
    } catch (err) {
      return { ok: false, error: `read_failed:${err.message}` };
    }
    const texts = [];
    for (const frame of frames) {
      const result = await sidecar.ocrImage(frame);
      if (!result.ok) {
        if (PERMANENT_ERRORS.has(result.error)) continue;
        return result;
      }
      const text = result.text.replace(/\s+/g, ' ').trim();
      if (text && result.confidence >= MIN_CONFIDENCE && !texts.includes(text)) texts.push(text);
    }
    const row = {
      version: OCR_VERSION,
      url: file.url,
      mtimeMs: before.mtimeMs,
      size: before.size,
      text: texts.join(' '),
    };
    store.set(NAMESPACE, row, file.url);
    load().set(file.url, { mtimeMs: row.mtimeMs, size: row.size, text: row.text });
    return { ok: true };
  }

  // Same pacing and give-up rule as clipIndex.backfill: one file at a time,
  // stop after `maxConsecutiveFailures` in a row (the sidecar is likely
  // down); the next scheduled round continues.
  async function backfill(
    files,
    { pauseMs = 250, maxConsecutiveFailures = 5, shouldStop = () => false } = {},
  ) {
    let processed = 0;
    let failed = 0;
    let consecutive = 0;
    let lastError;
    const done = (stoppedEarly) => ({ processed, failed, stoppedEarly, lastError });
    for (const file of pendingFiles(files)) {
      if (shouldStop()) return done(true);
      const result = await readFile(file);
      if (result.ok) {
        processed++;
        consecutive = 0;
      } else {
        failed++;
        consecutive++;
        lastError = result.error;
        if (consecutive >= maxConsecutiveFailures) return done(true);
      }
      if (pauseMs) await sleep(pauseMs);
    }
    return done(false);
  }

  function prune(files) {
    const present = new Set(files.map((f) => f.url));
    let removed = 0;
    for (const url of [...load().keys()]) {
      if (present.has(url)) continue;
      store.remove(NAMESPACE, url);
      load().delete(url);
      removed++;
    }
    return removed;
  }

  return { status, pendingFiles, textFor, backfill, prune };
}

// How clipIndex.runBackfillRound should word this index's log lines.
const OCR_ROUND_OPTIONS = {
  label: 'text search',
  verb: 'read',
  coverage: (s) => `${s.processed}/${s.total} files read, ${s.withText} with text`,
};

module.exports = {
  createOcrIndex,
  OCR_ROUND_OPTIONS,
  readFramesFromDisk,
  MIN_CONFIDENCE,
  NAMESPACE,
};
