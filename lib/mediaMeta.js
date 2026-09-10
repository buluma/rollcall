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
    try {
        const raw = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
        return raw && typeof raw === 'object' ? raw : {};
    } catch {
        return {};
    }
}

function saveAll(map) {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    // Temp file + rename, same as faceIndexer's saveIndex — writing straight
    // over META_FILE truncates it first, so a crash or a full disk mid-write
    // would destroy every file's metadata, not just the record being
    // written. None of it is recoverable: post dates, authors, captions and
    // stats are scraped once at download time and never fetched again.
    const tmp = META_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
    fs.renameSync(tmp, META_FILE);
}

/** All stored metadata, keyed by the media file's relative path. */
function getAllMediaMeta() {
    return loadAll();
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

/**
 * Drops `relPath`'s stored metadata and best-effort deletes its re-hosted
 * cover/avatar thumbnails from THUMBS_DIR (each is named after the media
 * file it belongs to — see downloadThumb — so nothing else references
 * them). Returns the removed record, or null if there was none.
 */
function deleteMediaMeta(relPath) {
    const all = loadAll();
    const meta = all[relPath];
    if (!meta) return null;
    delete all[relPath];
    saveAll(all);

    for (const url of [meta.coverUrl, meta.authorAvatarUrl]) {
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
    excludeVideoId(meta.sourceUrl);

    return meta;
}

function loadExcludedVideoIds() {
    try {
        const raw = JSON.parse(fs.readFileSync(EXCLUDED_FILE, 'utf8'));
        return Array.isArray(raw) ? raw.map(String) : [];
    } catch {
        return [];
    }
}

function saveExcludedVideoIds(ids) {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = EXCLUDED_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(ids));
    fs.renameSync(tmp, EXCLUDED_FILE);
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
    const match = AWEME_ID_RE.exec(sourceUrl || '');
    if (!match) return null;
    const id = match[1];
    const ids = loadExcludedVideoIds();
    if (!ids.includes(id)) {
        ids.push(id);
        saveExcludedVideoIds(ids);
    }
    return id;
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
    if (meta.author || meta.authorHandle || meta.authorAvatarUrl) {
        out.author = {
            name: meta.author || null,
            handle: meta.authorHandle || null,
            avatarUrl: meta.authorAvatarUrl || null,
        };
    }
    if (meta.stats) out.stats = meta.stats;
    if (meta.description) out.description = meta.description;
    if (meta.sourceUrl) out.sourceUrl = meta.sourceUrl;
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
    return Object.entries(all)
        .filter(([, meta]) => meta.sourceUrl)
        .sort((a, b) => (a[1].metaFetchedAt || 0) - (b[1].metaFetchedAt || 0))
        .slice(0, limit)
        .map(([relPath, meta]) => ({ relPath, sourceUrl: meta.sourceUrl }));
}

module.exports = {
    DATA_DIR,
    THUMBS_DIR,
    getAllMediaMeta,
    getMediaMeta,
    setMediaMeta,
    deleteMediaMeta,
    downloadThumb,
    applyMediaMeta,
    getRefreshCandidates,
    getExcludedVideoIds,
    isVideoIdExcluded,
    excludeVideoId,
};
