'use strict';

// Minimal media-dir scanner for the standalone server (server.js). Host apps
// that embed createFaceRoutes() directly typically already have their own
// media scanner and pass it in instead of this one.

const fs = require('fs');
const path = require('path');
const { performance } = require('node:perf_hooks');
const mediaMeta = require('./mediaMeta');
const sqliteStore = require('./sqliteStore');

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

// Reads one folder: its media files and subfolders, in directory order.
function readFolder(dir, baseDir) {
  const items = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { items, complete: false };
  }
  let complete = true;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.')) continue;
      items.push({ folder: full });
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
      items.push({ url: `/media-files/${encodedRel}`, type: kind, mtimeMs, size, rel });
    }
  }
  return { items, complete };
}

function walk(dir, baseDir, results, read = readFolder) {
  const { items, complete: folderComplete } = read(dir, baseDir);
  let complete = folderComplete;
  for (const item of items) {
    if (!item.folder) results.push(item);
    else if (!walk(item.folder, baseDir, results, read)) complete = false;
  }
  return complete;
}

// Folders listMediaDir() has read, by media directory and then folder path.
// Adding, removing or renaming a file changes its folder's mtime, so one stat
// per folder replaces one per file: 0.2 ms instead of ~320 ms for 28,700
// files in 51 folders on Heimdal (RC-134).
const rememberedFolders = new Map();
// Timestamps can't tell apart changes made within the same clock tick, and a
// file still being written changes without touching its folder. So a folder is
// only remembered once it and its files have been still for this long.
const SETTLED_MS = 2000;
// A file later overwritten in place doesn't touch its folder either, and a
// network mount can report a stale mtime, so nothing is trusted for longer.
const REMEMBER_MS = 60_000;
// The finished list from the last listMediaDir() call, by media directory:
// { token, files }. Reused while every folder is still remembered and the
// database has not changed, so ~70 ms of merging is done once (RC-167).
const finishedLists = new Map();

function folderReader(remembered, seen, onRead) {
  return (dir, baseDir) => {
    const now = Date.now();
    let stat;
    try {
      // Before reading, so a change during the read is caught next time.
      stat = fs.statSync(dir);
    } catch {
      onRead();
      return { items: [], complete: false };
    }
    const key = [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs].join(':');
    const known = remembered?.get(dir);
    if (known?.key === key && now - known.readAt < REMEMBER_MS) {
      seen.set(dir, known);
      return known;
    }
    onRead();
    const folder = { ...readFolder(dir, baseDir), key, readAt: now };
    const settled = ({ mtimeMs }) => Math.abs(now - mtimeMs) > SETTLED_MS;
    if (folder.complete && settled(stat) && folder.items.every((i) => i.folder || settled(i)))
      seen.set(dir, folder);
    return folder;
  };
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
  for (const file of mergeMetadata(collected, complete)) results.push(file);
  if (timing) {
    timing.walkMs = walkedAt - started;
    timing.metadataMs = performance.now() - walkedAt;
  }
  return complete;
}

/**
 * scanMediaDir() for pages that only show the library: folders that have not
 * changed since the last call are not read again. Metadata is always current.
 * A file overwritten in place can show its old size and date for up to a
 * minute. Anything that treats an absent file as deleted, or hashes or
 * indexes files, should use scanMediaDir().
 *
 * The files are frozen, because later calls hand out the same objects. Copy
 * one to change it.
 */
function listMediaDir(dir, baseDir, results, timing) {
  const started = timing ? performance.now() : 0;
  // Read before anything else: a write during this call must not be missed.
  const token = sqliteStore.changeToken();
  const seen = new Map();
  let unchanged = true;
  const read = folderReader(rememberedFolders.get(baseDir), seen, () => {
    unchanged = false;
  });
  const collected = [];
  const complete = walk(dir, baseDir, collected, read);
  // Only what this call saw, so folders that are gone are forgotten.
  rememberedFolders.set(baseDir, seen);

  const walkedAt = timing ? performance.now() : 0;
  let list = finishedLists.get(baseDir);
  if (!unchanged || list?.token !== token) {
    list = { token, files: mergeMetadata(collected, complete).map(freezeFile) };
    if (sqliteStore.changeToken() === token) finishedLists.set(baseDir, list);
    else finishedLists.delete(baseDir);
  }
  for (const file of list.files) results.push(file);
  if (timing) {
    timing.walkMs = walkedAt - started;
    timing.metadataMs = performance.now() - walkedAt;
  }
  return complete;
}

// How many files findMediaFiles() asks the disk about at a time.
const STAT_BATCH = 64;

/**
 * The media files on disk as { rel, type, size }, in no particular order and
 * without metadata. For looking something up among all of them: other requests
 * go on meanwhile, while scanMediaDir() holds them up for a second or more in a
 * large library (RC-208). Hidden files and folders are left out, and those that
 * cannot be read.
 */
async function findMediaFiles(baseDir, dir = baseDir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  const found = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(await findMediaFiles(baseDir, full));
      continue;
    }
    const type = entry.isFile() && MEDIA_EXTS.get(path.extname(entry.name).toLowerCase());
    if (type) files.push({ full, type });
  }
  for (let start = 0; start < files.length; start += STAT_BATCH) {
    const batch = files.slice(start, start + STAT_BATCH).map(async ({ full, type }) => {
      const stat = await fs.promises.stat(full).catch(() => null);
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      return stat ? [{ rel, type, size: stat.size }] : [];
    });
    found.push(...(await Promise.all(batch)));
  }
  return found.flat();
}

function freezeFile(file) {
  for (const value of Object.values(file)) {
    if (value !== null && typeof value === 'object') Object.freeze(value);
  }
  return Object.freeze(file);
}

// Adds stored metadata to the files a walk found and sorts them newest first.
function mergeMetadata(collected, complete) {
  const allMeta = complete
    ? mediaMeta.recordDiscoveredMedia(collected.map((item) => item.rel))
    : mediaMeta.getAllMediaMeta();
  const withMeta = collected.map((item) => {
    const meta = allMeta[item.rel] || null;
    const sortKey = meta?.createdAt ?? item.mtimeMs / 1000;
    return { item, meta, sortKey };
  });
  withMeta.sort((a, b) => b.sortKey - a.sortKey);
  return withMeta.map(({ item, meta }) => {
    const { url, type, size } = item;
    return mediaMeta.applyMediaMeta({ url, type, size }, meta);
  });
}

module.exports = {
  MEDIA_EXTS,
  scanMediaDir,
  listMediaDir,
  findMediaFiles,
};
