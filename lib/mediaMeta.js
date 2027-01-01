'use strict';

// Per-file metadata for TikTok downloads (cover thumbnail, author, stats,
// post date, caption) — captured once at download time (lib/tiktokDownload.js)
// and merged back in by mediaScanner.js so the media grid can show something
// richer than a bare filename. Entirely best-effort/optional: files that
// predate this feature, or were dropped into ROLLCALL_MEDIA_DIR by hand, simply
// have no entry here and the caller falls back to filesystem-derived values
// (mtime for sort order, filename for a label).
//
// Deliberately a separate store from rollcall-index.json — this is TikTok/media
// provenance, not face-detection state, and the two evolve independently.

const fs = require('fs');
const path = require('path');
const config = require('./config');
const sqliteStore = require('./sqliteStore');
const { downloadToFile } = require('./resilientDownloader');

const DATA_DIR = config.DATA_DIR || path.join(process.cwd(), 'data');
const META_FILE = path.join(DATA_DIR, 'media-meta.json');
const EXCLUDED_FILE = path.join(DATA_DIR, 'excluded-video-ids.json');
// Mirrors tiktokClient.js's own AWEME_ID_RE exactly — duplicated rather
// than required from there on purpose: mediaMeta.js and faceRoutes.js are
// deliberately free of any TikTok-network dependency (tiktokClient.js pulls
// in tiktokProfileScraper.js, which eagerly loads jsdom/playwright at
// require time), so a host app embedding just the face/media routes never
// pays that cost. Keep both regexes in sync if TikTok's URL shape changes.
const AWEME_ID_RE = /\/(?:video|photo)\/(\d+)/;
// Cover/avatar thumbnails live under DATA_DIR (like faceIndexer's own
// .rollcall crops), not inside ROLLCALL_MEDIA_DIR — mediaScanner.js's recursive
// walk would otherwise pick up a cover image as if it were its own
// standalone media-grid entry.
const THUMBS_DIR = path.join(DATA_DIR, '.media-thumbs');

function loadAll() {
  const raw = sqliteStore.importJson('media-meta', META_FILE, null);
  return raw && typeof raw === 'object' ? raw : {};
}

function saveAll(map) {
  sqliteStore.set('media-meta', map);
}

// The parsed store, shared between /media-list requests while the database is
// unchanged. Parsing every request cost ~21 ms on a 9.8k-file library (RC-54).
// Callers of readAllShared() must not mutate the result; writers use loadAll()
// for a private copy.
let shared = null;

function readAllShared() {
  const token = sqliteStore.changeToken();
  if (shared?.token === token) return shared.all;
  const all = loadAll();
  // loadAll() can write (a one-time JSON import), and another connection can
  // commit while it reads; only cache a value known to match its token.
  shared = sqliteStore.changeToken() === token ? { token, all } : null;
  return all;
}

/** All stored metadata, keyed by the media file's relative path. */
function getAllMediaMeta() {
  return loadAll();
}

/**
 * The same metadata as getAllMediaMeta(), reused between requests until the
 * store changes. Read-only: callers must not mutate the result.
 */
function getSharedMediaMeta() {
  return readAllShared();
}

function getMediaMeta(relPath) {
  return loadAll()[relPath] || null;
}

/** Merge `meta` into whatever's already stored for `relPath` (if anything). */
function setMediaMeta(relPath, meta) {
  const all = loadAll();
  all[relPath] = { ...(all[relPath] || {}), ...meta };
  saveAll(all);
  return all[relPath];
}

/**
 * Capture an import event without changing the original media date. `metadata`
 * is merged in the same write, because every write rewrites the whole store.
 */
function recordImport(relPath, event, metadata = null) {
  return recordImports([relPath], event, metadata)[0];
}

/** recordImport() for files that came in together, in one write for all of them. */
function recordImports(
  relPaths,
  { method, arrivedAt, importJobId, sourceUrl, sourceAccount, originalName },
  metadata = null,
) {
  if (!['upload', 'download', 'photo-set'].includes(method))
    throw new Error('Unknown import method');
  const timestamp = arrivedAt || Math.floor(Date.now() / 1000);
  const all = loadAll();
  let changed = false;
  const events = relPaths.map((relPath) => {
    const existing = all[relPath]?.provenance;
    // Metadata refreshes or repeated hooks must not reset a known import event.
    const isKnown = existing?.arrivalBasis === 'imported';
    if (isKnown && !metadata) return existing;
    const provenance = isKnown
      ? existing
      : {
          method,
          arrivedAt: timestamp,
          arrivalBasis: 'imported',
          importJobId: importJobId || null,
          sourceUrl: sourceUrl || null,
          sourceAccount: sourceAccount || null,
          originalName: originalName || null,
        };
    all[relPath] = { ...all[relPath], ...metadata, ...(!isKnown && { provenance }) };
    changed = true;
    return provenance;
  });
  if (changed) saveAll(all);
  return events;
}

/** Establish a legacy baseline once, then timestamp newly discovered files. */
function recordDiscoveredMedia(relPaths) {
  const initialized = sqliteStore.get('media-meta', 'discovery-state')?.initialized === true;
  const current = readAllShared();
  // The common case: every file already has provenance, so nothing to write.
  if (initialized && relPaths.every((rel) => current[rel]?.provenance)) return current;
  const all = loadAll();
  const now = Math.floor(Date.now() / 1000);
  let changed = false;
  for (const rel of relPaths) {
    const meta = all[rel] || {};
    if (meta.provenance) continue;
    all[rel] = {
      ...meta,
      provenance: {
        method: meta.sourceUrl ? 'download' : 'filesystem',
        arrivedAt: initialized ? now : null,
        arrivalBasis: initialized ? 'discovered' : 'unknown',
        importJobId: null,
        sourceUrl: meta.sourceUrl || null,
        sourceAccount: meta.authorHandle || null,
        originalName: null,
      },
    };
    changed = true;
  }
  if (changed) saveAll(all);
  // Write after the baseline so a crash cannot make legacy files look new.
  if (!initialized) sqliteStore.set('media-meta', { initialized: true }, 'discovery-state');
  return all;
}

/**
 * Give files from before arrival tracking an estimated arrival time.
 * `arrivals` maps a relative path to a Unix-seconds estimate. Only files whose
 * provenance has no arrival time change; they are marked reviewed so old
 * files do not reappear in the New media inbox. Returns how many changed.
 */
function backfillEstimatedArrivals(arrivals) {
  // One transaction: a write from the running server between this read and
  // write makes the write fail instead of being silently overwritten.
  return sqliteStore.transaction(() => {
    const all = loadAll();
    const now = Math.floor(Date.now() / 1000);
    let updated = 0;
    for (const [rel, arrivedAt] of Object.entries(arrivals)) {
      const meta = all[rel];
      if (!meta?.provenance || meta.provenance.arrivedAt > 0) continue;
      if (!(Number.isFinite(arrivedAt) && arrivedAt > 0)) continue;
      all[rel] = {
        ...meta,
        provenance: { ...meta.provenance, arrivedAt, arrivalBasis: 'estimated' },
        inboxReviewedAt: meta.inboxReviewedAt || now,
      };
      updated++;
    }
    if (updated) saveAll(all);
    return updated;
  });
}

/**
 * Store video lengths in seconds, keyed by relative path; 0 marks a file whose
 * length cannot be read. Reading them takes a while, so files deleted or given
 * a length since are left alone.
 */
function recordDurations(durations) {
  sqliteStore.transaction(() => {
    const all = loadAll();
    for (const [rel, duration] of Object.entries(durations)) {
      if (all[rel] && all[rel].duration == null) all[rel] = { ...all[rel], duration };
    }
    saveAll(all);
  });
}

function reviewMedia(relPaths, reviewed = true) {
  const all = loadAll();
  const now = Math.floor(Date.now() / 1000);
  for (const rel of relPaths) {
    if (!all[rel]?.provenance?.arrivedAt) continue;
    all[rel] = { ...all[rel], inboxReviewedAt: reviewed ? now : null };
  }
  saveAll(all);
}

/**
 * Download a thumbnail (cover or author avatar) from TikTok's CDN into
 * THUMBS_DIR and return the local `/api/media/media-thumbs/<name>` URL that
 * serves it. TikTok's cover/avatar URLs are signed and expire (an
 * `x-expires` query param a few hours out) — storing the URL itself would
 * silently start 403ing once it lapses, so this fetches the bytes once,
 * same as the video/photo download it accompanies. Returns null (not a
 * throw) on failure — a missing thumbnail shouldn't fail the whole
 * download, the caller just won't have a coverUrl/avatarUrl for that file.
 */
async function downloadThumb(sourceUrl, filename) {
  if (!sourceUrl) return null;
  try {
    fs.mkdirSync(THUMBS_DIR, { recursive: true });
    const dest = path.join(THUMBS_DIR, filename);
    await downloadToFile([{ url: sourceUrl }], dest);
    return `/api/media/media-thumbs/${encodeURIComponent(filename)}`;
  } catch {
    return null;
  }
}

/** deleteMediaMetas() for one file. Returns the removed record, or null if there was none. */
function deleteMediaMeta(relPath) {
  return deleteMediaMetas([relPath])[0] || null;
}

/**
 * Drops each path's stored metadata and best-effort deletes its re-hosted
 * cover/avatar thumbnails from THUMBS_DIR (each is named after the media
 * file it belongs to — see downloadThumb — so nothing else references
 * them). Every write rewrites the whole store, so a batch is saved once.
 * Returns the removed records; paths without one are skipped.
 */
function deleteMediaMetas(relPaths) {
  const all = loadAll();
  const removed = [];
  for (const relPath of relPaths) {
    if (!all[relPath]) continue;
    removed.push(all[relPath]);
    delete all[relPath];
  }
  if (!removed.length) return removed;
  saveAll(all);

  for (const url of removed.flatMap((meta) => [meta.coverUrl, meta.authorAvatarUrl])) {
    if (!url) continue;
    try {
      const filename = decodeURIComponent(url.split('/').pop() || '');
      if (!filename) continue;
      const abs = path.join(THUMBS_DIR, filename);
      if (abs.startsWith(THUMBS_DIR + path.sep) && fs.existsSync(abs)) fs.unlinkSync(abs);
    } catch {
      // best-effort cleanup — a leftover thumbnail file is harmless
    }
  }

  // Deleting a file's metadata only ever happens as part of actually
  // deleting the file itself (faceRoutes.js's delete routes, right after
  // deleteMediaFile/deleteMediaFiles) — "delete" should mean gone for
  // good, not "gone until the next /download-profile or
  // /download-favorites cron run re-downloads the exact same post" (see
  // the sourceUrl-canonicalization fix in #81 — dedup there only ever
  // checks *currently-stored* mediaMeta, so a deleted file's video id
  // would otherwise look brand new again). A no-op for a file with no
  // sourceUrl, or one that doesn't resolve to a real video/photo id
  // (manually-added media, or a short link that was never canonicalized
  // before #81 shipped).
  excludeVideoIds(removed.map((meta) => meta.sourceUrl));

  return removed;
}

function loadExcludedVideoIds() {
  const raw = sqliteStore.importJson('excluded-video-ids', EXCLUDED_FILE, []);
  return Array.isArray(raw) ? raw.map(String) : [];
}

function saveExcludedVideoIds(ids) {
  sqliteStore.set('excluded-video-ids', ids);
}

/** Every video/photo id that should never be auto-downloaded again. */
function getExcludedVideoIds() {
  return loadExcludedVideoIds();
}

function isVideoIdExcluded(id) {
  if (!id) return false;
  return loadExcludedVideoIds().includes(String(id));
}

// Extracts the video/photo id from `sourceUrl` (same shape
// tiktokDownload.js stores — the canonical, resolved URL as of #81) and
// permanently excludes it, if one is found. Idempotent — excluding an
// already-excluded id is a no-op write, not a duplicate entry. Returns the
// excluded id, or null if `sourceUrl` didn't resolve to one.
function excludeVideoId(sourceUrl) {
  return excludeVideoIds([sourceUrl])[0] || null;
}

/** excludeVideoId() for many URLs, saved in one write. Returns the ids found. */
function excludeVideoIds(sourceUrls) {
  const found = sourceUrls
    .map((sourceUrl) => AWEME_ID_RE.exec(sourceUrl || '')?.[1])
    .filter(Boolean);
  if (!found.length) return found;
  const ids = loadExcludedVideoIds();
  const added = [...new Set(found)].filter((id) => !ids.includes(id));
  if (added.length) saveExcludedVideoIds([...ids, ...added]);
  return found;
}

/**
 * Merge a stored metadata record onto a {url, type} media entry, in the
 * shape the UI expects — shared by mediaScanner.js (the media-list grid)
 * and faceRoutes.js's GET /persons/:id (a person's own media grid) so the
 * two don't drift. A no-op (returns `out` unchanged) when `meta` is falsy —
 * most files, especially anything predating this feature or not downloaded
 * via /tiktok/download, simply have none.
 */
function applyMediaMeta(out, meta) {
  if (!meta) return out;
  if (meta.coverUrl) out.coverUrl = meta.coverUrl;
  if (meta.createdAt) out.createdAt = meta.createdAt;
  // A photo post's metadata can carry the length of its sound.
  if (meta.duration > 0 && out.type !== 'image') out.duration = meta.duration;
  if (meta.author || meta.authorHandle || meta.authorAvatarUrl) {
    out.author = {
      name: meta.author || null,
      handle: meta.authorHandle || null,
      avatarUrl: meta.authorAvatarUrl || null,
    };
  }
  // Copied so a caller editing a result cannot change the shared store copy.
  if (meta.stats) out.stats = { ...meta.stats };
  if (meta.description) out.description = meta.description;
  if (meta.music) out.music = { ...meta.music };
  if (meta.sourceUrl) out.sourceUrl = meta.sourceUrl;
  if (meta.provenance) out.provenance = { ...meta.provenance };
  if (meta.inboxReviewedAt) out.inboxReviewedAt = meta.inboxReviewedAt;
  return out;
}

/**
 * Files eligible for a stats/caption refresh (see lib/tiktokDownload.js's
 * refreshMeta) — anything with a stored sourceUrl, oldest-fetched first so
 * a periodic job works through the whole library over time instead of
 * hammering the same few files. metaFetchedAt is unset until the first
 * refresh runs, so those sort first (0 sorts before any real timestamp).
 */
function getRefreshCandidates(limit) {
  const all = loadAll();
  // A failed attempt (metaAttemptedAt) counts as recent too, so a dead post
  // goes to the back of the line instead of blocking it.
  const lastTried = (meta) => Math.max(meta.metaFetchedAt || 0, meta.metaAttemptedAt || 0);
  return Object.entries(all)
    .filter(([, meta]) => meta.sourceUrl)
    .sort((a, b) => lastTried(a[1]) - lastTried(b[1]))
    .slice(0, limit)
    .map(([relPath, meta]) => ({ relPath, sourceUrl: meta.sourceUrl }));
}

/**
 * Where a favorite came from, as people say it: TikTok, Uploaded, or the
 * site's domain.
 * @param {string | null | undefined} sourceUrl
 */
function sourceLabel(sourceUrl) {
  if (!sourceUrl) return 'Uploaded';
  const match = String(sourceUrl).match(/^https?:\/\/([^/]+)/i);
  if (!match) return 'Other source';
  const host = match[1].toLowerCase().replace(/^www\./, '');
  return host === 'tiktok.com' || host.endsWith('.tiktok.com') ? 'TikTok' : host;
}

module.exports = {
  DATA_DIR,
  THUMBS_DIR,
  getAllMediaMeta,
  getSharedMediaMeta,
  getMediaMeta,
  setMediaMeta,
  sourceLabel,
  recordImport,
  recordImports,
  recordDiscoveredMedia,
  backfillEstimatedArrivals,
  recordDurations,
  reviewMedia,
  deleteMediaMeta,
  deleteMediaMetas,
  downloadThumb,
  applyMediaMeta,
  getRefreshCandidates,
  getExcludedVideoIds,
  isVideoIdExcluded,
  excludeVideoId,
};
