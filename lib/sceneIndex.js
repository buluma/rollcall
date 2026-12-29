'use strict';

// Extra search pictures for long videos (RC-163): the CLIP vectors of scenes
// that a video's thumbnail does not show, each with its time. Smart search can
// rank a video by the best of them.
//
// One json_store row per video, apart from the thumbnail vectors in clipIndex:
// those stay the only vectors every other feature uses. Same freshness rules,
// so a row is redone when the file's mtime or size changes. A video with no
// other scene gets a row without frames, so it is not looked at again.
//
// Vectors are kept in memory only for searching. Otherwise they stay in the
// database, and memory holds just what the backfill needs.

const fs = require('fs');
const sqliteStore = require('./sqliteStore');
const faceSidecarClient = require('./faceSidecarClient');
const { encodeVector, decodeVector } = require('./clipIndex');
const { sceneLimit, pickSceneFrames, dropRepeats } = require('./sceneFrames');
const { probeDuration } = require('./videoDurations');

const NAMESPACE = 'clip-scenes';
// Bump when the model or the way pictures are chosen changes.
const SCENE_VERSION = 1;
// Rounds are kept shorter than the time between them, so rows of deleted files
// go soon and scheduled integrity checks, which wait for a round, get a turn.
const MAX_ROUND_MS = 8 * 60_000;
const BUSY_CHECK_MS = 1000;
// Taken off a picture's score. A video with several pictures has more chances of
// a high score by luck than a file with one. Without this, videos over 10 minutes
// took 12% of the best 200 places in a simulation, while they are 2% of the files.
const SCENE_HANDICAP = 0.01;
// Pictures compared before other requests get a turn: a few milliseconds of work.
const PICTURES_PER_TURN = 2000;
const MAX_LOCAL_ATTEMPTS = 3;
// Sidecar answers about this one picture. Any other failure counts as an outage.
const PICTURE_ERRORS = new Set(['image_decode_failed', 'image_too_large']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What ROLLCALL_SCENE_SEARCH asks for: 'off', 'store' or 'search'. */
function sceneMode(value, logger) {
  const mode = (value || 'off').trim().toLowerCase();
  if (['off', 'store', 'search'].includes(mode)) return mode;
  logger.warn('ROLLCALL_SCENE_SEARCH must be "off", "store" or "search", so it is off.');
  return 'off';
}

/**
 * Whether a time is within ROLLCALL_SCENE_HOURS_UTC, such as "20-3" for 20:00 to
 * 03:00. In UTC because that is the clock of the container.
 */
function sceneHours(value, logger) {
  if (!value?.trim()) return () => false;
  const [, from, to] = (/^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(value) ?? []).map(Number);
  if (!(from < 24 && to <= 24 && from !== to)) {
    logger.warn(
      'ROLLCALL_SCENE_HOURS_UTC must be two hours in UTC, like "20-3", so it is not used.',
    );
    return () => false;
  }
  return (now = new Date()) => {
    const hour = now.getUTCHours();
    return from < to ? hour >= from && hour < to : hour >= from || hour < to;
  };
}

// The vectors of one video behind each other, which takes less memory than apart.
function joinVectors(vectors) {
  const joined = new Float32Array(vectors.reduce((sum, { length }) => sum + length, 0));
  let offset = 0;
  for (const vector of vectors) {
    joined.set(vector, offset);
    offset += vector.length;
  }
  return joined;
}

/**
 * @param {object} deps
 * @param {(url: string) => string} deps.resolvePath - media URL to absolute path.
 * @param {(url: string) => Float32Array | null} deps.thumbnailVectorFor - clipIndex.vectorFor.
 * @param {(file: { url: string }) => boolean} [deps.isThumbnailFresh] - clipIndex.isFresh.
 * @param {boolean} [deps.keepVectors] - whether withScenes() will be used; it needs both.
 */
function createSceneIndex({
  resolvePath,
  thumbnailVectorFor,
  isThumbnailFresh,
  keepVectors = false,
  store = sqliteStore,
  sidecar = faceSidecarClient,
  pickFrames = pickSceneFrames,
  readDuration = probeDuration,
}) {
  let cache = null;
  // url -> { mtimeMs, size, tries, localTries } of files that failed, in memory.
  const failures = new Map();

  function entryOf({ version, mtimeMs, size, frames }) {
    // Rows of another version are kept in view, so that they are still pruned.
    if (version !== SCENE_VERSION) return { count: 0 };
    const entry = { mtimeMs, size, count: frames.length };
    if (keepVectors && frames.length) {
      entry.times = frames.map(({ t }) => t);
      entry.vectors = joinVectors(frames.map(({ v }) => decodeVector(v)));
    }
    return entry;
  }

  function load() {
    cache ??= new Map(store.listAll(NAMESPACE).map((row) => [row.url, entryOf(row)]));
    return cache;
  }

  function statOf(file) {
    try {
      const { mtimeMs, size } = fs.statSync(resolvePath(file.url));
      return { mtimeMs, size };
    } catch {
      return null;
    }
  }

  const sameStat = (a, b) => Boolean(a && b) && a.mtimeMs === b.mtimeMs && a.size === b.size;

  // A video of unknown length is looked at once to find out.
  const mayHaveScenes = (file) =>
    file.type === 'video' && (file.duration == null || sceneLimit(file.duration) > 0);

  function pendingFiles(files) {
    return files.filter(
      (file) =>
        mayHaveScenes(file) &&
        thumbnailVectorFor(file.url) &&
        !sameStat(load().get(file.url), statOf(file)),
    );
  }

  function status(files) {
    const videos = files.filter(mayHaveScenes);
    const checked = videos.flatMap(({ url }) => load().get(url) ?? []);
    return {
      total: videos.length,
      checked: checked.length,
      pictures: checked.reduce((sum, { count }) => sum + count, 0),
    };
  }

  function noteFailure(file, isLocal) {
    const st = statOf(file);
    const known = failures.get(file.url);
    const { tries, localTries } = sameStat(known, st) ? known : { tries: 0, localTries: 0 };
    failures.set(file.url, { ...st, tries: tries + 1, localTries: localTries + Number(isLocal) });
  }

  function setAside(file) {
    const known = failures.get(file.url);
    return known?.localTries >= MAX_LOCAL_ATTEMPTS && sameStat(known, statOf(file));
  }

  // Never passes on a message that could hold the file name: it is logged.
  async function findScenes(file, signal) {
    const videoPath = resolvePath(file.url);
    let duration = file.duration;
    if (duration == null) {
      duration = await readDuration(videoPath).catch(() => 0);
      if (!duration) return { ok: false, isLocal: true, error: 'read_failed:no video length' };
    }
    let frames;
    try {
      frames = await pickFrames(videoPath, { duration, signal });
    } catch (err) {
      return { ok: false, isLocal: true, error: `read_failed:${err.message}` };
    }
    for (const frame of frames) {
      if (signal.aborted) return { ok: false };
      const result = await sidecar.embedImage(frame.image);
      if (!result.ok)
        return { ok: false, isLocal: PICTURE_ERRORS.has(result.error), error: result.error };
      frame.vector = result.embedding;
    }
    return { ok: true, frames: dropRepeats(frames, thumbnailVectorFor(file.url)) };
  }

  // `skipped` means that nothing went wrong but the video has to wait.
  async function storeScenes(file, isBusy) {
    const before = statOf(file);
    if (!before) return { skipped: true };
    const controller = new AbortController();
    const watch = setInterval(() => isBusy() && controller.abort(), BUSY_CHECK_MS);
    let result;
    try {
      result = await findScenes(file, controller.signal);
    } finally {
      clearInterval(watch);
    }
    // A file that changed or went away meanwhile must not get a row.
    if (controller.signal.aborted || !sameStat(before, statOf(file))) return { skipped: true };
    if (!result.ok) return result;
    const frames = result.frames.map(({ t, vector }) => ({
      t: Math.round(t * 1000) / 1000,
      v: encodeVector(vector),
    }));
    const row = { version: SCENE_VERSION, url: file.url, ...before, frames };
    store.set(NAMESPACE, row, file.url);
    load().set(file.url, entryOf(row));
    return { ok: true };
  }

  /**
   * One round, one video at a time. It waits while `isBusy` reports other work,
   * and ends after `maxMs` or when the sidecar is away; the next round goes on
   * from there. `isReady` is asked only when there is something to do.
   */
  async function backfill(
    files,
    {
      enabled = true,
      isReady = () => true,
      isBusy = () => false,
      pauseMs = 250,
      maxMs = MAX_ROUND_MS,
      busyCheckMs = BUSY_CHECK_MS,
      maxConsecutiveFailures = 5,
    } = {},
  ) {
    const counts = { processed: 0, failed: 0, stoppedEarly: false, lastError: undefined };
    if (!enabled) return counts;
    // Files that failed before go last, so that they cannot hold up the others.
    const triesOf = ({ url }) => failures.get(url)?.tries ?? 0;
    const pending = pendingFiles(files)
      .filter((file) => !setAside(file))
      .sort((a, b) => triesOf(a) - triesOf(b));
    if (!pending.length) return counts;

    const endAt = Date.now() + maxMs;
    // Short jobs come all the time: the thumbnail round starts together with this
    // one, and new files are indexed. Ending for them would end every round.
    const isFreeInTime = async () => {
      while (Date.now() < endAt) {
        if (!isBusy()) return true;
        await sleep(busyCheckMs);
      }
      return false;
    };
    if (!(await isFreeInTime()) || !isReady(files)) return counts;

    let consecutive = 0;
    for (const file of pending) {
      if (!(await isFreeInTime())) break;
      // Asked before every video, as decoding one is wasted when the sidecar is away.
      const health = await sidecar.health();
      if (!health.ok) {
        counts.failed++;
        return { ...counts, stoppedEarly: true, lastError: health.error || 'sidecar not healthy' };
      }
      const result = await storeScenes(file, isBusy);
      if (result.ok) {
        counts.processed++;
        consecutive = 0;
        failures.delete(file.url);
      } else if (!result.skipped) {
        counts.failed++;
        counts.lastError = result.error;
        noteFailure(file, result.isLocal);
        if (!result.isLocal && ++consecutive >= maxConsecutiveFailures)
          return { ...counts, stoppedEarly: true };
      }
      if (pauseMs) await sleep(pauseMs);
    }
    return counts;
  }

  /** Drops the rows of videos that no longer exist. Returns how many went. */
  function prune(files) {
    const present = new Set(files.map(({ url }) => url));
    const gone = [...load().keys()].filter((url) => !present.has(url));
    for (const url of gone) {
      store.remove(NAMESPACE, url);
      load().delete(url);
    }
    return gone.length;
  }

  /**
   * `scored` ({ file, score } by thumbnail) with the score and time `t` of a
   * video's best picture where that is the better one and reaches `minScore`.
   * Works in short turns, so that other requests are not held up.
   */
  async function withScenes(query, scored, minScore) {
    const results = [];
    let compared = 0;
    for (const item of scored) {
      const { file } = item;
      const row = load().get(file.url);
      const best = row?.vectors ? bestPicture(query, row) : null;
      // The files are asked last, and only about the few that matter.
      const wins =
        best &&
        best.score > item.score &&
        best.score >= minScore &&
        sameStat(row, statOf(file)) &&
        isThumbnailFresh(file);
      results.push(wins ? { file, ...best } : item);
      compared += row?.count ?? 0;
      if (compared >= PICTURES_PER_TURN) {
        compared = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    return results;
  }

  return {
    load,
    hasRows: () => load().size > 0,
    status,
    pendingFiles,
    backfill,
    prune,
    withScenes,
  };
}

function bestPicture(query, { times, vectors }) {
  let best = { score: -Infinity };
  times.forEach((t, picture) => {
    const offset = picture * query.length;
    let sum = 0;
    for (let i = 0; i < query.length; i++) sum += vectors[offset + i] * query[i];
    if (sum > best.score) best = { score: sum, t };
  });
  return { ...best, score: best.score - SCENE_HANDICAP };
}

// How clipIndex.runBackfillRound should word this index's log lines.
const SCENE_ROUND_OPTIONS = {
  label: 'scene pictures',
  verb: 'checked',
  coverage: ({ checked, total, pictures }) =>
    `${checked}/${total} long videos checked, ${pictures} pictures stored`,
};

module.exports = {
  createSceneIndex,
  sceneHours,
  sceneMode,
  SCENE_HANDICAP,
  SCENE_ROUND_OPTIONS,
  NAMESPACE,
};
