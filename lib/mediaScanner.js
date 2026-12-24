'use strict';

// Minimal media-dir scanner for the standalone server (server.js). Host apps
// that embed createFaceRoutes() directly typically already have their own
// media scanner and pass it in instead of this one.

const fs = require('fs');
const path = require('path');
const { performance } = require('node:perf_hooks');
const mediaMeta = require('./mediaMeta');

const MEDIA_EXTS = new Map([
  ['.mp4', 'video'],
  ['.webm', 'video'],
  ['.mkv', 'video'],
  ['.mov', 'video'],
  ['.jpg', 'image'],
  ['.jpeg', 'image'],
  ['.png', 'image'],
  ['.webp', 'image'],
  ['.gif', 'image'],
]);

function walk(dir, baseDir, results) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  let complete = true;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.')) continue;
      if (!walk(full, baseDir, results)) complete = false;
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      const kind = MEDIA_EXTS.get(ext);
      if (!kind) continue;
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      const encodedRel = rel.split('/').map(encodeURIComponent).join('/');
      // Dirent (from readdirSync withFileTypes) carries no mtime —
      // needs its own stat call. A file that vanishes mid-scan (or
      // is otherwise unreadable) just sorts as oldest rather than
      // aborting the whole scan over one race.
      let mtimeMs = 0;
      let size = 0;
      try {
        ({ mtimeMs, size } = fs.statSync(full));
      } catch {
        complete = false;
        continue;
      }
      // `rel` (not yet percent-encoded) is the same key
      // tiktokDownload.js's mediaMeta.setMediaMeta() stores under —
      // it's the plain filename for a flat download.
      results.push({ url: `/media-files/${encodedRel}`, type: kind, mtimeMs, size, rel });
    }
  }
  return complete;
}

// Newest first — most of what lands in ROLLCALL_MEDIA_DIR comes from
// /tiktok/download, and a media feed reading oldest-first (effectively
// filesystem/readdir order, which isn't even guaranteed to be creation
// order) buries what you just downloaded at the bottom. Prefers the TikTok
// post's actual creation date (mediaMeta, when a file has it) over mtime —
// mtime is "when this machine downloaded it", which can lag well behind
// "when it was actually posted" if you download an old video today; mtime
// remains the fallback for files with no metadata (manually-added media,
// or anything downloaded before this field existed).
//
// Returns true only when every directory and file was read. A false return
// means `results` may be missing files that still exist (an unreadable
// subtree, or a missing/unmounted root), so callers must not treat an
// absent file as deleted. Callers that ignore the return value are
// unaffected.
function scanMediaDir(dir, baseDir, results, timing) {
  const started = timing ? performance.now() : 0;
  const collected = [];
  const complete = walk(dir, baseDir, collected);

  const walkedAt = timing ? performance.now() : 0;
  const allMeta = complete
    ? mediaMeta.recordDiscoveredMedia(collected.map((item) => item.rel))
    : mediaMeta.getAllMediaMeta();
  const withMeta = collected.map((item) => {
    const meta = allMeta[item.rel] || null;
    const sortKey = meta?.createdAt ?? item.mtimeMs / 1000;
    return { item, meta, sortKey };
  });
  withMeta.sort((a, b) => b.sortKey - a.sortKey);

  for (const { item, meta } of withMeta) {
    const { url, type, size } = item;
    results.push(mediaMeta.applyMediaMeta({ url, type, size }, meta));
  }
  if (timing) {
    timing.walkMs = walkedAt - started;
    timing.metadataMs = performance.now() - walkedAt;
  }
  return complete;
}

module.exports = {
  MEDIA_EXTS,
  scanMediaDir,
};
