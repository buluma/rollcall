"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const sharp = require("sharp");
const config = require("./config");

// Perceptual-duplicate detection: TikTok reposts/reuploads are often the
// exact same clip re-encoded (different resolution/bitrate/container), so a
// byte hash never matches even though the pixels are near-identical. Uses a
// classic difference hash (dHash): shrink to a tiny greyscale thumbnail,
// compare each pixel to its right neighbor, pack the 1-bit results into a
// 64-bit fingerprint. Two dHashes with a small Hamming distance means
// visually similar frames — cheap, no ML, no new heavyweight dependency
// (sharp is already a dependency here; ffmpeg/ffprobe are already required
// at runtime for face-detection's own video frame extraction).
//
// Hash cache lives in DATA_DIR/dedup-hashes.json, keyed by the media file's
// relative path (same key mediaMeta.js uses), same load/temp-write/rename
// pattern as the rest of this codebase's small JSON stores. Keyed off
// mtimeMs so a replaced/re-encoded file gets rehashed instead of serving a
// stale fingerprint forever.

const DATA_DIR = config.DATA_DIR || path.join(process.cwd(), "data");
const HASH_FILE = path.join(DATA_DIR, "dedup-hashes.json");
const HASH_SIZE = 9; // 9x8 greyscale -> 8x8 adjacent-pixel comparisons -> 64 bits
const DEFAULT_THRESHOLD = Number(config.DEDUP_HAMMING_THRESHOLD || 10);

function execFilePromise(command, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(command, args, opts, (err, stdout, stderr) => {
      resolve({ err, stdout, stderr });
    });
  });
}

function loadHashes() {
  try {
    const raw = JSON.parse(fs.readFileSync(HASH_FILE, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function saveHashes(map) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = HASH_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
  fs.renameSync(tmp, HASH_FILE);
}

/** dHash a still image already on disk. Returns a 16-char hex string, or null on failure. */
async function hashImageFile(absPath) {
  try {
    const { data } = await sharp(absPath)
      .greyscale()
      .resize(HASH_SIZE, HASH_SIZE - 1, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    let bits = "";
    for (let row = 0; row < HASH_SIZE - 1; row++) {
      for (let col = 0; col < HASH_SIZE - 1; col++) {
        const left = data[row * HASH_SIZE + col];
        const right = data[row * HASH_SIZE + col + 1];
        bits += left > right ? "1" : "0";
      }
    }
    return BigInt(`0b${bits}`).toString(16).padStart(16, "0");
  } catch {
    return null;
  }
}

/** Grabs one representative frame (10% into the clip) and hashes that. */
async function hashVideoFile(absPath) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fpi-dedup-"));
  const framePath = path.join(tempDir, "frame.jpg");
  try {
    const probe = await execFilePromise(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        absPath,
      ],
      { timeout: 10000 },
    );
    const duration = Number.parseFloat(probe.stdout);
    const seekTo =
      Number.isFinite(duration) && duration > 0 ? duration * 0.1 : 0;
    const result = await execFilePromise(
      "ffmpeg",
      [
        "-y",
        "-ss",
        String(seekTo),
        "-i",
        absPath,
        "-frames:v",
        "1",
        "-q:v",
        "2",
        framePath,
      ],
      { timeout: 30000 },
    );
    if (result.err || !fs.existsSync(framePath)) return null;
    return await hashImageFile(framePath);
  } catch {
    return null;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function hashFile(absPath, type) {
  if (type === "video") return hashVideoFile(absPath);
  return hashImageFile(absPath);
}

function hammingDistance(hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== hexB.length) return Infinity;
  let xor = BigInt(`0x${hexA}`) ^ BigInt(`0x${hexB}`);
  let distance = 0;
  while (xor > 0n) {
    distance += Number(xor & 1n);
    xor >>= 1n;
  }
  return distance;
}

function urlToRel(url) {
  const marker = "/media-files/";
  const idx = url.indexOf(marker);
  if (idx === -1) return null;
  try {
    return decodeURIComponent(url.slice(idx + marker.length));
  } catch {
    return null;
  }
}

/**
 * Hashes every file in `files` (objects with at least {url, type} — the
 * shape scanMediaDir() returns), skipping any whose cached hash is still
 * fresh (same mtime), then greedily groups files whose Hamming distance to
 * an existing group's first member is within `threshold`. Returns only
 * groups with 2+ files — a file that matches nothing isn't a "duplicate" of
 * anything. Best-effort per file: one that fails to hash (corrupt,
 * unreadable, missing ffmpeg) is just left out of every group rather than
 * failing the whole scan.
 */
async function scanAndGroup(mediaDataDir, files, threshold = DEFAULT_THRESHOLD) {
  const cache = loadHashes();
  const seenRel = new Set();
  const hashed = [];

  for (const file of files) {
    const rel = urlToRel(file.url);
    if (!rel) continue;
    seenRel.add(rel);
    const absPath = path.join(mediaDataDir, rel);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(absPath).mtimeMs;
    } catch {
      continue; // gone since scanMediaDir ran — skip, don't cache
    }
    let entry = cache[rel];
    if (!entry || entry.mtimeMs !== mtimeMs) {
      const phash = await hashFile(absPath, file.type);
      entry = { phash, mtimeMs };
      // Only persist successes — a null hash is usually transient (missing
      // ffmpeg, a locked file), and caching it by mtime would hide the
      // file from every future scan until it's rewritten, not just this
      // one.
      if (phash) cache[rel] = entry;
      else delete cache[rel];
    }
    if (entry.phash)
      hashed.push({ url: file.url, type: file.type, phash: entry.phash });
  }

  // Drop entries for files no longer on disk so the cache doesn't grow
  // forever as the library changes.
  for (const rel of Object.keys(cache)) {
    if (!seenRel.has(rel)) delete cache[rel];
  }
  saveHashes(cache);

  const groups = [];
  for (const item of hashed) {
    const group = groups.find(
      (g) => hammingDistance(g[0].phash, item.phash) <= threshold,
    );
    if (group) group.push(item);
    else groups.push([item]);
  }

  // similarity surfaces *why* a group's files were flagged together — the
  // 64-bit dHash's Hamming distance to the group's first (anchor) file,
  // expressed as a 0-100% match, since a raw bit-distance number means
  // nothing to a user deciding whether two files really are duplicates.
  return groups
    .filter((g) => g.length > 1)
    .map((g, i) => ({
      id: `dupe_${i}`,
      files: g.map((f) => ({
        url: f.url,
        type: f.type,
        similarity: Math.round(
          ((64 - hammingDistance(g[0].phash, f.phash)) / 64) * 100,
        ),
      })),
    }));
}

module.exports = {
  scanAndGroup,
  hammingDistance,
  hashImageFile,
  hashVideoFile,
  HASH_FILE,
  _private: { urlToRel, loadHashes, saveHashes },
};
