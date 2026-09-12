"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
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
const RESULT_FILE = path.join(DATA_DIR, "dedup-results.json");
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
 * fresh (same mtime), then groups connected files whose Hamming distance is
 * within `threshold`. Returns only groups with 2+ files — a file that matches
 * nothing isn't a "duplicate" of anything. Best-effort per file: one that fails to hash (corrupt,
 * unreadable, missing ffmpeg) is just left out of every group rather than
 * failing the whole scan.
 */
function notifyProgress(onProgress, progress) {
  if (typeof onProgress !== "function") return;
  try {
    onProgress(progress);
  } catch {
    // Progress reporting must never turn a successful media scan into a
    // failed one merely because a listener went away or threw.
  }
}

function groupHashedFiles(hashed, threshold) {
  const ordered = [...hashed].sort((a, b) => a.url.localeCompare(b.url));
  const parents = ordered.map((_, index) => index);

  function find(index) {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }

  function union(left, right) {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  }

  // Connected components make grouping transitive and independent of media
  // traversal order: when A matches B and B matches C, all three belong to
  // one review group even if A is just outside the threshold from C.
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      if (hammingDistance(ordered[i].phash, ordered[j].phash) <= threshold) {
        union(i, j);
      }
    }
  }

  const components = new Map();
  for (let i = 0; i < ordered.length; i++) {
    const root = find(i);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(ordered[i]);
  }

  return Array.from(components.values())
    .filter((group) => group.length > 1)
    .map((group) => {
      const urls = group.map((file) => file.url);
      const stableId = crypto
        .createHash("sha256")
        .update(urls.join("\0"))
        .digest("hex")
        .slice(0, 12);
      return {
        id: `dupe_${stableId}`,
        files: group.map((file) => {
          const closestDistance = Math.min(
            ...group
              .filter((other) => other !== file)
              .map((other) => hammingDistance(file.phash, other.phash)),
          );
          return {
            url: file.url,
            type: file.type,
            similarity: Math.round(((64 - closestDistance) / 64) * 100),
          };
        }),
      };
    });
}

async function scanWithReport(
  mediaDataDir,
  files,
  threshold = DEFAULT_THRESHOLD,
  { onProgress } = {},
) {
  const cache = loadHashes();
  const seenRel = new Set();
  const hashed = [];
  const fileStates = {};
  const failedUrls = [];
  let processed = 0;

  for (const file of files) {
    const rel = urlToRel(file.url);
    if (!rel) {
      failedUrls.push(file.url || "Unknown media");
      processed++;
      notifyProgress(onProgress, {
        processed,
        total: files.length,
        hashed: hashed.length,
        skipped: processed - hashed.length,
      });
      continue;
    }
    seenRel.add(rel);
    const absPath = path.join(mediaDataDir, rel);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(absPath).mtimeMs;
    } catch {
      failedUrls.push(file.url);
      processed++;
      notifyProgress(onProgress, {
        processed,
        total: files.length,
        hashed: hashed.length,
        skipped: processed - hashed.length,
      });
      continue; // gone since scanMediaDir ran — skip, don't cache
    }
    fileStates[rel] = mtimeMs;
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
    if (entry.phash) {
      hashed.push({ url: file.url, type: file.type, phash: entry.phash });
    } else {
      failedUrls.push(file.url);
    }
    processed++;
    notifyProgress(onProgress, {
      processed,
      total: files.length,
      hashed: hashed.length,
      skipped: processed - hashed.length,
    });
    // Cached files avoid all async image/video work. Yield periodically so
    // the HTTP server can still answer progress requests during a large,
    // fully cached scan instead of monopolizing the event loop until done.
    if (processed % 25 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  // Drop entries for files no longer on disk so the cache doesn't grow
  // forever as the library changes.
  for (const rel of Object.keys(cache)) {
    if (!seenRel.has(rel)) delete cache[rel];
  }
  saveHashes(cache);

  return {
    groups: groupHashedFiles(hashed, threshold),
    total: files.length,
    hashed: hashed.length,
    skipped: files.length - hashed.length,
    failedUrls,
    scannedAt: new Date().toISOString(),
    threshold,
    fileStates,
  };
}

async function scanAndGroup(mediaDataDir, files, threshold = DEFAULT_THRESHOLD) {
  return (await scanWithReport(mediaDataDir, files, threshold)).groups;
}

function publicScanReport(report) {
  return {
    groups: report.groups,
    total: report.total,
    hashed: report.hashed,
    skipped: report.skipped,
    failedUrls: report.failedUrls,
    scannedAt: report.scannedAt,
  };
}

function saveScanReport(report) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = RESULT_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...report }, null, 2));
  fs.renameSync(tmp, RESULT_FILE);
}

function currentFileStates(mediaDataDir, files) {
  const states = {};
  for (const file of files) {
    const rel = urlToRel(file.url);
    if (!rel) continue;
    try {
      states[rel] = fs.statSync(path.join(mediaDataDir, rel)).mtimeMs;
    } catch {
      // A file disappearing between directory enumeration and validation
      // makes the saved result stale, represented by its missing key.
    }
  }
  return states;
}

function sameFileStates(left, right) {
  if (!left || !right) return false;
  const leftEntries = Object.entries(left).sort(([a], [b]) => a.localeCompare(b));
  const rightEntries = Object.entries(right).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(leftEntries) === JSON.stringify(rightEntries);
}

function loadScanReport(mediaDataDir, files) {
  try {
    const saved = JSON.parse(fs.readFileSync(RESULT_FILE, "utf8"));
    if (
      saved?.version !== 1 ||
      saved.threshold !== DEFAULT_THRESHOLD ||
      !Array.isArray(saved.groups) ||
      !Array.isArray(saved.failedUrls) ||
      !Number.isInteger(saved.total) ||
      !Number.isInteger(saved.hashed) ||
      !Number.isInteger(saved.skipped) ||
      typeof saved.scannedAt !== "string" ||
      !sameFileStates(saved.fileStates, currentFileStates(mediaDataDir, files))
    ) {
      return null;
    }
    return publicScanReport(saved);
  } catch {
    return null;
  }
}

function clearScanReport() {
  fs.rmSync(RESULT_FILE, { force: true });
}

module.exports = {
  scanAndGroup,
  scanWithReport,
  hammingDistance,
  hashImageFile,
  hashVideoFile,
  HASH_FILE,
  RESULT_FILE,
  saveScanReport,
  loadScanReport,
  clearScanReport,
  _private: { urlToRel, loadHashes, saveHashes, groupHashedFiles, sameFileStates },
};
