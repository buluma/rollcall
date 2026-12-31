'use strict';

// CLIP semantic search over the library (RC-39). Each media file gets one
// image embedding from the sidecar's /embed-image, taken from the same 480px
// grid thumbnail the Library shows (for video that's the thumbnailer's frame
// grab), and a search ranks files by dot product with the /embed-text
// embedding of the query. Both are L2-normalised by the sidecar, so the dot
// product is cosine similarity.
//
// Vectors live in sqliteStore's json_store (one row per media URL) and are
// mirrored in memory for ranking: ~9k files x 512 floats is ~18 MB and a
// brute-force pass takes milliseconds, so no vector index is needed.

const fs = require('fs');
const sharp = require('sharp');
const config = require('./config');
const sqliteStore = require('./sqliteStore');
const { THUMB_SIZE } = require('./thumbnailer');
const faceSidecarClient = require('./faceSidecarClient');

const NAMESPACE = 'clip-embeddings';
// Bump when the model or the thumbnail input changes, so old vectors are
// treated as stale and re-embedded.
const EMBEDDING_VERSION = 1;

// CLIP always returns a full ranking, even when nothing in the library
// matches the query: in a 300-item probe, queries with no real match still
// produced top scores (0.25-0.28) as high as queries with real matches, so a
// fixed score threshold can't tell them apart. Keeping only results clearly
// above the candidate set's own median drops the bulk of the unrelated
// items. It still leaves some noise when the library has no match at all.
const MIN_MARGIN_OVER_MEDIAN = 0.03;
// How many search results to show at most. search() returns every match and
// leaves the cut to the caller, whose own filters have to run first.
const MAX_RESULTS = 500;
// "Find more like this" (RC-74) ranks by a stored image vector instead of
// text. Image-to-image scores sit much higher and their spread depends on
// the source: in a 40-source probe of the 10k-file library, per-source
// medians ranged 0.48-0.75 while the top-50 neighbours sat about 0.15-0.24
// above their own median, so this also has to be relative to the median, and
// wider than the text margin.
const SIMILAR_MARGIN_OVER_MEDIAN = 0.12;
const MAX_SIMILAR_RESULTS = 100;
// Failures that come from the file or this host (unreadable media, no
// thumbnail), not the sidecar. They say nothing about a sidecar outage, so
// they don't count toward backfill's give-up rule (RC-61).
const LOCAL_ERRORS = new Set([
  'file_missing',
  'thumbnail_failed',
  'image_decode_failed',
  'image_too_large',
]);
// A file that fails locally this many rounds in a row, unchanged, is set
// aside until it changes or the process restarts, so a broken file isn't
// re-tried (and logged) every round forever.
const MAX_LOCAL_ATTEMPTS = 3;

function encodeVector(vector) {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64');
}

function decodeVector(encoded) {
  const buf = Buffer.from(encoded, 'base64');
  // Copy into a fresh, aligned buffer: Buffer.from may share a pooled slab.
  const out = new Float32Array(buf.byteLength / 4);
  new Uint8Array(out.buffer).set(buf);
  return out;
}

function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} deps
 * @param {(url: string) => string} deps.resolvePath - media URL to absolute path.
 * @param {(absPath: string, relPath: string, type: string) => Promise<string|null>} deps.thumbPath
 *   - absolute path of the file's grid thumbnail JPEG, generating it if needed.
 */
function createClipIndex({
  resolvePath,
  thumbPath,
  store = sqliteStore,
  sidecar = faceSidecarClient,
} = {}) {
  let cache = null;
  // url -> { mtimeMs, size, count } of files that failed locally, in memory.
  const localFailures = new Map();
  let embedding = false;

  function load() {
    if (cache) return cache;
    cache = new Map();
    for (const row of store.listAll(NAMESPACE)) {
      if (row?.version !== EMBEDDING_VERSION || typeof row.url !== 'string') continue;
      cache.set(row.url, { mtimeMs: row.mtimeMs, size: row.size, vector: decodeVector(row.v) });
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

  function status(files) {
    const entries = load();
    return { total: files.length, embedded: files.filter((f) => entries.has(f.url)).length };
  }

  function pendingFiles(files) {
    return files.filter((file) => !isFresh(file));
  }

  async function prepareImage(file) {
    const absPath = resolvePath(file.url);
    const before = statOf(file);
    if (!before) return { ok: false, error: 'file_missing' };
    const relPath = decodeURIComponent(file.url.slice('/media-files/'.length));
    const thumb = await thumbPath(absPath, relPath, file.type);
    if (!thumb) return { ok: false, error: 'thumbnail_failed' };
    let bytes;
    try {
      bytes = fs.readFileSync(thumb);
    } catch {
      return { ok: false, error: 'thumbnail_failed' };
    }
    return { ok: true, before, bytes };
  }

  function saveEmbedding(file, before, result) {
    if (!result.ok) return result;
    const row = {
      version: EMBEDDING_VERSION,
      url: file.url,
      mtimeMs: before.mtimeMs,
      size: before.size,
      v: encodeVector(result.embedding),
    };
    store.set(NAMESPACE, row, file.url);
    load().set(file.url, { mtimeMs: before.mtimeMs, size: before.size, vector: result.embedding });
    return { ok: true };
  }

  async function embedFile(file) {
    const input = await prepareImage(file);
    if (!input.ok) return input;
    return saveEmbedding(file, input.before, await sidecar.embedImage(input.bytes));
  }

  function sameStat(entry, st) {
    return Boolean(entry && st) && entry.mtimeMs === st.mtimeMs && entry.size === st.size;
  }

  function setAside(file) {
    const entry = localFailures.get(file.url);
    return entry?.count >= MAX_LOCAL_ATTEMPTS && sameStat(entry, statOf(file));
  }

  function noteLocalFailure(file) {
    const st = statOf(file);
    const entry = localFailures.get(file.url);
    const count = sameStat(entry, st) ? entry.count + 1 : 1;
    localFailures.set(file.url, { mtimeMs: st?.mtimeMs, size: st?.size, count });
  }

  // Whether nothing is left to embed, apart from files set aside as broken.
  function isCaughtUp(files) {
    return pendingFiles(files).every(setAside);
  }

  // Embeds missing or stale thumbnails. Pace one request at a time on the
  // shared sidecar. Local media failures stay pending without ending the round
  // before healthy files can be attempted (RC-61).
  async function backfill(files, options) {
    embedding = true;
    try {
      return await embedPending(files, options);
    } finally {
      embedding = false;
    }
  }

  async function embedPending(
    files,
    {
      pauseMs = 250,
      maxConsecutiveFailures = 5,
      shouldStop = () => false,
      batchSize = config.ROLLCALL_CLIP_BATCH_SIZE,
    } = {},
  ) {
    let embedded = 0;
    let failed = 0;
    let consecutive = 0;
    let lastError;
    const done = (stoppedEarly) => ({ embedded, failed, stoppedEarly, lastError });
    let batchSupported = typeof sidecar.embedImages === 'function';
    const size = Number(batchSize);
    const batchLimit = Number.isInteger(size)
      ? Math.max(1, Math.min(size, faceSidecarClient.CLIP_MAX_BATCH_SIZE))
      : 1;
    const pending = pendingFiles(files);

    function record(file, result) {
      if (result.ok) {
        embedded++;
        consecutive = 0;
        localFailures.delete(file.url);
      } else {
        failed++;
        lastError = result.error;
        if (LOCAL_ERRORS.has(result.error)) noteLocalFailure(file);
        else consecutive++;
      }
      return !result.ok && !LOCAL_ERRORS.has(result.error) && consecutive >= maxConsecutiveFailures;
    }

    for (let offset = 0; offset < pending.length;) {
      if (shouldStop()) return done(true);
      // Keep each request within the existing consecutive failure budget.
      const width = batchSupported
        ? Math.max(1, Math.min(batchLimit, maxConsecutiveFailures - consecutive))
        : 1;
      const group = [];
      while (offset < pending.length && group.length < width) {
        const file = pending[offset++];
        if (setAside(file)) continue;
        if (shouldStop()) return done(true);
        group.push({ file, input: await prepareImage(file) });
      }
      const valid = group.filter(({ input }) => input.ok);
      let results;
      if (valid.length > 1) {
        if (shouldStop()) return done(true);
        const batch = await sidecar.embedImages(valid.map(({ input }) => input.bytes));
        if (batch.ok) results = batch.results;
        else if (batch.status === 404 || batch.status === 405) batchSupported = false;
        else if (batch.status !== 413) results = valid.map(() => batch);
      }

      let index = 0;
      for (const { file, input } of group) {
        let result = input;
        if (input.ok) {
          if (!results && shouldStop()) return done(true);
          const reply = results ? results[index++] : await sidecar.embedImage(input.bytes);
          result = saveEmbedding(file, input.before, reply);
        }
        if (record(file, result)) return done(true);
        if (!results && pauseMs) await sleep(pauseMs);
      }
      if (results && pauseMs) await sleep(pauseMs);
    }
    return done(false);
  }

  // Drops vectors for media that no longer exists. Returns how many went.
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

  // Ranks `files` (already filtered by the caller, vault rules included)
  // against the query text. Files without a vector yet are left out.
  //
  // `withScenes` (sceneIndex.withScenes) lets a long video rank by a stored
  // picture of another scene, whose time the result then has as `t`. The median
  // stays that of the thumbnails, so other files are judged as without it.
  async function search(text, files, { withScenes } = {}) {
    const query = await sidecar.embedText(text);
    if (!query.ok) return { ok: false, error: query.error };
    let scored = score(query.embedding, files);
    const mid = medianScore(scored);
    const minScore = mid + MIN_MARGIN_OVER_MEDIAN;
    if (withScenes) scored = await withScenes(query.embedding, scored, minScore);
    return select(scored, mid, minScore);
  }

  // Ranks `files` (already filtered by the caller, vault rules included)
  // against the stored vector of the file at `url`, which is left out of the
  // results. A source with no vector, or one changed since it was embedded,
  // is reported as not indexed rather than ranked by stale content.
  function similar(url, files) {
    if (!isFresh({ url })) return { ok: false, error: 'not_indexed' };
    const query = load().get(url).vector;
    const others = files.filter((file) => file.url !== url);
    const scored = score(query, others);
    const mid = medianScore(scored);
    return select(scored, mid, mid + SIMILAR_MARGIN_OVER_MEDIAN, MAX_SIMILAR_RESULTS);
  }

  // Files without a vector yet are left out.
  function score(query, files) {
    const entries = load();
    const scored = [];
    for (const file of files) {
      const entry = entries.get(file.url);
      if (entry) scored.push({ file, score: dot(entry.vector, query) });
    }
    return scored;
  }

  const medianScore = (scored) => median(scored.map((s) => s.score));

  function select(scored, mid, minScore, maxResults = Infinity) {
    const results = scored
      .filter((s) => s.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, maxResults);
    return { ok: true, results, median: mid, considered: scored.length };
  }

  function vectorFor(url) {
    return load().get(url)?.vector || null;
  }

  // Embeds an arbitrary image (a reverse-search upload) the way library
  // files were embedded: the thumbnailer's square cover crop as JPEG, so a
  // query and its own library copy land on near-identical vectors.
  async function embedQuery(filePath) {
    const bytes = await sharp(filePath)
      .rotate()
      .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'cover' })
      .jpeg({ quality: 80 })
      .toBuffer();
    return sidecar.embedImage(bytes);
  }

  return {
    status,
    isFresh,
    pendingFiles,
    isCaughtUp,
    isEmbedding: () => embedding,
    embedFile,
    backfill,
    prune,
    search,
    similar,
    vectorFor,
    embedQuery,
  };
}

// One scheduled pass for the server's background loop: drop vectors for
// deleted media, then embed what's new or changed. Logs only when the pass
// did something, so an up-to-date library stays quiet.
// Also drives ocrIndex: `label`, `verb` and `coverage` word the log line for
// whichever index this is, and its backfill counts either `embedded`
// (clipIndex) or `processed` (ocrIndex).
// `scanComplete: false` (scanMediaDir's return value) means `files` may be
// missing media that still exists, so nothing is pruned that round (RC-59).
async function runBackfillRound(
  index,
  files,
  {
    logger,
    label = 'clip search',
    verb = 'embedded',
    coverage = (s) => `${s.embedded}/${s.total} files embedded`,
    scanComplete = true,
    ...backfillOpts
  } = {},
) {
  if (!scanComplete) {
    logger?.warn(`${label}: media scan was incomplete; keeping entries for files it did not see`);
  }
  const pruned = scanComplete ? index.prune(files) : 0;
  const { lastError, ...counts } = await index.backfill(files, backfillOpts);
  const { failed, stoppedEarly } = counts;
  const done = counts.embedded ?? counts.processed ?? 0;
  const summary = `(${coverage(index.status(files))})`;
  if (stoppedEarly && failed) {
    logger?.warn(
      `${label}: stopped after ${failed} failures in a row (last: ${lastError}); ${verb} ${done}, pruned ${pruned} ${summary}`,
    );
  } else if (done || failed || pruned) {
    logger?.info(`${label}: ${verb} ${done}, failed ${failed}, pruned ${pruned} ${summary}`);
  }
  return { ...counts, pruned, ...(lastError ? { lastError } : {}) };
}

module.exports = {
  createClipIndex,
  encodeVector,
  decodeVector,
  runBackfillRound,
  MIN_MARGIN_OVER_MEDIAN,
  SIMILAR_MARGIN_OVER_MEDIAN,
  MAX_RESULTS,
  NAMESPACE,
  EMBEDDING_VERSION,
};
