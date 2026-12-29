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
//
// Videos also keep each frame's text with its time (`frames: [{t, text}]`),
// so a search hit can open the clip where the text was seen (RC-73). Video
// rows written before that have no `frames`: they stay searchable by their
// merged text and are re-read by the normal paced backfill, rather than
// bumping OCR_VERSION, which would drop every row at once.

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
// Characters of context kept on each side of a match in a search snippet.
const SNIPPET_CONTEXT = 40;
// Sidecar answers that mean "this image will never decode", not "try later".
const PERMANENT_ERRORS = new Set(['image_decode_failed']);
// Same local-failure rules as clipIndex: a missing or unreadable file (or a
// failed ffmpeg frame grab) doesn't count toward backfill's give-up rule,
// and one that keeps failing unchanged is set aside after this many rounds.
const MAX_LOCAL_ATTEMPTS = 3;
const isLocalError = (error) => error === 'file_missing' || error.startsWith('read_failed:');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runFfmpeg(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 30000 }, (err, stdout) => {
      if (err) reject(new Error(`${command}: ${err.killed ? 'timed out' : err.message}`));
      else resolve(stdout);
    });
  });
}

// Duration of the video stream and its frame interval, in seconds.
async function probeVideo(absPath) {
  const out = await runFfmpeg('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=duration,avg_frame_rate:format=duration',
    '-of',
    'json',
    absPath,
  ]);
  const info = JSON.parse(out);
  const stream = info.streams?.[0] || {};
  const duration = Number.parseFloat(stream.duration ?? info.format?.duration);
  if (!Number.isFinite(duration)) throw new Error('ffprobe: no video duration');
  const [num, den] = String(stream.avg_frame_rate || '')
    .split('/')
    .map(Number);
  const frameInterval = num > 0 && den > 0 ? den / num : 0.1;
  return { duration, frameInterval };
}

async function grabFrame(absPath, seconds) {
  const out = path.join(os.tmpdir(), `rollcall-ocr-${crypto.randomUUID()}.jpg`);
  try {
    await runFfmpeg('ffmpeg', [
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
    ]);
    const frame = fs.statSync(out, { throwIfNoEntry: false });
    if (!frame?.size) throw new Error('ffmpeg: no frame');
    return fs.readFileSync(out);
  } finally {
    await fs.promises.rm(out, { force: true }).catch(() => {});
  }
}

// Photos are read as-is; videos as a few frames (fewer for short clips),
// each with the time it was taken from ({seconds, image}; seconds is null
// for a photo). Any ffprobe/ffmpeg failure throws, so the file is retried
// instead of being stored with partial or no text (RC-61). Seeking past the
// last frame can leave no output, so skip seeks a short clip doesn't reach
// up front.
async function readFramesFromDisk(absPath, type) {
  if (type !== 'video') return [{ seconds: null, image: fs.readFileSync(absPath) }];
  const { duration, frameInterval } = await probeVideo(absPath);
  const frames = [];
  for (const seconds of VIDEO_FRAME_SECONDS) {
    if (seconds + frameInterval > duration) continue;
    frames.push({ seconds, image: await grabFrame(absPath, seconds) });
  }
  return frames;
}

// The part of `text` around the first occurrence of `query` (already
// lowercased), with an ellipsis where it was cut.
function snippetAround(text, query) {
  const at = text.toLowerCase().indexOf(query);
  if (at === -1) return null;
  const start = Math.max(0, at - SNIPPET_CONTEXT);
  const end = Math.min(text.length, at + query.length + SNIPPET_CONTEXT);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

/**
 * @param {object} deps
 * @param {(url: string) => string} deps.resolvePath - media URL to absolute path.
 * @param {(absPath: string, type: string) => Promise<{seconds: number | null, image: Buffer}[]>} [deps.readFrames]
 */
function createOcrIndex({
  resolvePath,
  readFrames = readFramesFromDisk,
  store = sqliteStore,
  sidecar = faceSidecarClient,
} = {}) {
  let cache = null;
  // url -> { mtimeMs, size, count } of files that failed locally, in memory.
  const localFailures = new Map();
  // url -> how often the sidecar failed on it, in memory.
  const sidecarFailures = new Map();

  function load() {
    if (cache) return cache;
    cache = new Map();
    for (const row of store.listAll(NAMESPACE)) {
      if (row?.version !== OCR_VERSION || typeof row.url !== 'string') continue;
      cache.set(row.url, {
        mtimeMs: row.mtimeMs,
        size: row.size,
        text: row.text || '',
        frames: Array.isArray(row.frames) ? row.frames : null,
      });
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

  // A video read before frame times were kept counts as not fresh, so the
  // backfill re-reads it.
  function isFresh(file) {
    const entry = load().get(file.url);
    if (!entry) return false;
    if (file.type === 'video' && !entry.frames) return false;
    const st = statOf(file);
    return Boolean(st) && st.mtimeMs === entry.mtimeMs && st.size === entry.size;
  }

  function textFor(url) {
    return load().get(url)?.text || '';
  }

  // Where `query` was seen in the file's on-screen text: the first video
  // frame showing it ({t: seconds, snippet}), or {t: null, snippet} for a
  // photo or a video read before frame times were kept. Null when the text
  // doesn't contain it.
  function matchFor(url, query) {
    const q = String(query || '')
      .trim()
      .toLowerCase();
    const entry = load().get(url);
    if (!q || !entry?.text) return null;
    for (const frame of entry.frames || []) {
      const snippet = snippetAround(frame.text, q);
      if (snippet) return { t: frame.t, snippet };
    }
    const snippet = snippetAround(entry.text, q);
    return snippet ? { t: null, snippet } : null;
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
    const timed = [];
    for (const { seconds, image } of frames) {
      const result = await sidecar.ocrImage(image);
      if (!result.ok) {
        if (PERMANENT_ERRORS.has(result.error)) continue;
        return result;
      }
      const text = result.text.replace(/\s+/g, ' ').trim();
      if (!text || result.confidence < MIN_CONFIDENCE) continue;
      if (!texts.includes(text)) texts.push(text);
      if (seconds != null) timed.push({ t: seconds, text });
    }
    const row = {
      version: OCR_VERSION,
      url: file.url,
      mtimeMs: before.mtimeMs,
      size: before.size,
      text: texts.join(' '),
      ...(file.type === 'video' ? { frames: timed } : {}),
    };
    store.set(NAMESPACE, row, file.url);
    load().set(file.url, {
      mtimeMs: row.mtimeMs,
      size: row.size,
      text: row.text,
      frames: row.frames || null,
    });
    return { ok: true };
  }

  function sameStat(entry, st) {
    return Boolean(entry && st) && entry.mtimeMs === st.mtimeMs && entry.size === st.size;
  }

  function setAside(file) {
    const entry = localFailures.get(file.url);
    return entry?.count >= MAX_LOCAL_ATTEMPTS && sameStat(entry, statOf(file));
  }

  function backlog(files) {
    let remaining = 0;
    let skipped = 0;
    for (const file of pendingFiles(files)) {
      if (setAside(file)) skipped++;
      else remaining++;
    }
    return { remaining, setAside: skipped };
  }

  function noteLocalFailure(file) {
    const st = statOf(file);
    const entry = localFailures.get(file.url);
    const count = sameStat(entry, st) ? entry.count + 1 : 1;
    localFailures.set(file.url, { mtimeMs: st?.mtimeMs, size: st?.size, count });
  }

  // Same pacing and give-up rule as clipIndex.backfill: one file at a time,
  // stop after `maxConsecutiveFailures` in a row (the sidecar is likely
  // down); the next scheduled round continues. Local failures are counted
  // but skipped past, as in clipIndex.backfill.
  //
  // Files the sidecar failed on before go last. Vision can fail on the same
  // pictures every time, and those would end every round before the files
  // behind them get a turn (RC-185).
  //
  // Also returns what backlog() would report afterwards (`remaining` and
  // `setAside`), counted from this round's own pass so the status doesn't
  // need a second stat of every media file (RC-79).
  async function backfill(
    files,
    { pauseMs = 250, maxConsecutiveFailures = 5, shouldStop = () => false } = {},
  ) {
    let processed = 0;
    let failed = 0;
    let consecutive = 0;
    let lastError;
    // Kept apart from lastError so a local failure late in the round doesn't
    // hide that the sidecar failed earlier in it (RC-77).
    let lastSidecarError;
    let remaining = 0;
    let skipped = 0;
    const triesOf = ({ url }) => sidecarFailures.get(url) ?? 0;
    const pending = pendingFiles(files).sort((a, b) => triesOf(a) - triesOf(b));
    // Files the round didn't reach. setAside() only stats a file that has
    // already failed locally MAX_LOCAL_ATTEMPTS times.
    const done = (stoppedEarly, unreached = []) => {
      for (const file of unreached) {
        if (setAside(file)) skipped++;
        else remaining++;
      }
      return {
        processed,
        failed,
        stoppedEarly,
        lastError,
        ...(lastSidecarError ? { lastSidecarError } : {}),
        remaining,
        setAside: skipped,
      };
    };
    for (let i = 0; i < pending.length; i++) {
      const file = pending[i];
      if (setAside(file)) {
        skipped++;
        continue;
      }
      if (shouldStop()) return done(true, pending.slice(i));
      const result = await readFile(file);
      if (result.ok) {
        processed++;
        consecutive = 0;
        localFailures.delete(file.url);
        sidecarFailures.delete(file.url);
      } else if (isLocalError(result.error)) {
        failed++;
        lastError = result.error;
        noteLocalFailure(file);
        if (localFailures.get(file.url).count >= MAX_LOCAL_ATTEMPTS) skipped++;
        else remaining++;
      } else {
        failed++;
        consecutive++;
        remaining++;
        lastError = result.error;
        lastSidecarError = result.error;
        sidecarFailures.set(file.url, triesOf(file) + 1);
        if (consecutive >= maxConsecutiveFailures) return done(true, pending.slice(i + 1));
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

  return { status, pendingFiles, textFor, matchFor, backfill, prune, backlog };
}

// How clipIndex.runBackfillRound should word this index's log lines.
const OCR_ROUND_OPTIONS = {
  label: 'text search',
  verb: 'read',
  coverage: (s) => `${s.processed}/${s.total} files read, ${s.withText} with text`,
};

// Maintenance's one-line cause for a round's failures. A sidecar failure
// wins over a local one: the sidecar being down blocks every file, while a
// local failure affects only that file.
function roundErrorMessage(round) {
  if (round.lastSidecarError) return 'OCR service request failed';
  if (round.lastError) return 'Could not read media';
  return null;
}

// Maintenance's view of the OCR backfill loop, kept up to date by server.js
// around each scheduled round. It lives here, not in the shared loop, because
// only this index reports a backlog and these OCR-worded errors (RC-78).
function createOcrStatus({ enabled = true } = {}) {
  const status = { state: enabled ? 'waiting' : 'disabled', lastSuccessAt: null };
  return {
    status,
    roundStarted() {
      status.state = 'running';
    },
    roundFinished(round, scanComplete) {
      const { remaining, setAside } = round;
      const clean = scanComplete && !round.failed && !round.stoppedEarly && !setAside;
      Object.assign(status, {
        state: clean ? (remaining ? 'pending' : 'up-to-date') : 'attention',
        remaining,
        setAside,
        failed: round.failed,
        partial: !scanComplete,
        error: roundErrorMessage(round),
        ...(clean && !remaining ? { lastSuccessAt: new Date().toISOString() } : {}),
      });
    },
    // The round threw before it could report, so nothing is known about the
    // backlog. `partial` is left as the last round found it rather than
    // claiming the scan was complete.
    roundFailed() {
      Object.assign(status, {
        state: 'attention',
        remaining: null,
        setAside: null,
        failed: null,
        error: 'OCR backfill failed',
      });
    },
  };
}

module.exports = {
  createOcrIndex,
  createOcrStatus,
  OCR_ROUND_OPTIONS,
  roundErrorMessage,
  readFramesFromDisk,
  MIN_CONFIDENCE,
  NAMESPACE,
};
