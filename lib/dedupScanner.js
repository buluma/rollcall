'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const sharp = require('sharp');
const config = require('./config');
const sqliteStore = require('./sqliteStore');

// Exact duplicates are identified with SHA-256, not image similarity. A
// shoot can contain intentionally different frames with the same person,
// outfit and background, so perceptual similarity must never make a file
// eligible for deletion. dHash remains cached as a future non-destructive
// "similar shots" signal, but this scanner returns byte-identical files only.
//
// Hash cache lives in SQLite, keyed by the media file's relative path.
// Size, mtime and ctime detect replacement even when mtime is preserved.
// Legacy entries without this complete signature are upgraded on the next scan.

const DATA_DIR = config.DATA_DIR || path.join(process.cwd(), 'data');
const HASH_FILE = path.join(DATA_DIR, 'dedup-hashes.json');
const RESULT_FILE = path.join(DATA_DIR, 'dedup-results.json');
const HASH_SIZE = 9; // 9x8 greyscale -> 8x8 adjacent-pixel comparisons -> 64 bits
const SCAN_RESULT_VERSION = 3;

function execFilePromise(command, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(command, args, opts, (err, stdout, stderr) => {
      resolve({ err, stdout, stderr });
    });
  });
}

function loadHashes() {
  const raw = sqliteStore.importJson('dedup-hashes', HASH_FILE, null);
  return raw && typeof raw === 'object' ? raw : {};
}

function saveHashes(map) {
  sqliteStore.set('dedup-hashes', map);
}

/** dHash a still image already on disk. Returns a 16-char hex string, or null on failure. */
async function hashImageFile(absPath) {
  try {
    const { data } = await sharp(absPath)
      .greyscale()
      .resize(HASH_SIZE, HASH_SIZE - 1, { fit: 'fill' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    let bits = '';
    for (let row = 0; row < HASH_SIZE - 1; row++) {
      for (let col = 0; col < HASH_SIZE - 1; col++) {
        const left = data[row * HASH_SIZE + col];
        const right = data[row * HASH_SIZE + col + 1];
        bits += left > right ? '1' : '0';
      }
    }
    return BigInt(`0b${bits}`).toString(16).padStart(16, '0');
  } catch {
    return null;
  }
}

/** Grabs one representative frame (10% into the clip) and hashes that. */
async function hashVideoFile(absPath) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dedup-'));
  const framePath = path.join(tempDir, 'frame.jpg');
  try {
    const probe = await execFilePromise(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        absPath,
      ],
      { timeout: 10000 },
    );
    const duration = Number.parseFloat(probe.stdout);
    const seekTo = Number.isFinite(duration) && duration > 0 ? duration * 0.1 : 0;
    const result = await execFilePromise(
      'ffmpeg',
      ['-y', '-ss', String(seekTo), '-i', absPath, '-frames:v', '1', '-q:v', '2', framePath],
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

function hashContentFile(absPath) {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(absPath);
    stream.on('error', () => resolve(null));
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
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
  const marker = '/media-files/';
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
 * fresh (same size, mtime and ctime), then groups matching SHA-256 digests.
 * Returns only groups with 2+ files — a file that matches nothing isn't a
 * "duplicate" of anything. Best-effort per file: unreadable or changing
 * content is left out of every group rather than
 * failing the whole scan.
 */
function notifyProgress(onProgress, progress) {
  if (typeof onProgress !== 'function') return;
  try {
    onProgress(progress);
  } catch {
    // Progress reporting must never turn a successful media scan into a
    // failed one merely because a listener went away or threw.
  }
}

function groupHashedFiles(hashed) {
  const byContent = new Map();
  for (const file of hashed) {
    if (!file.sha256) continue;
    if (!byContent.has(file.sha256)) byContent.set(file.sha256, []);
    byContent.get(file.sha256).push(file);
  }

  return Array.from(byContent.values())
    .filter((group) => group.length > 1)
    .map((group) => {
      group.sort((a, b) => a.url.localeCompare(b.url));
      const urls = group.map((file) => file.url);
      const stableId = crypto
        .createHash('sha256')
        .update(urls.join('\0'))
        .digest('hex')
        .slice(0, 12);
      return {
        id: `dupe_${stableId}`,
        files: group.map((file) => ({
          url: file.url,
          type: file.type,
          similarity: 100,
          matchType: 'exact',
          size: file.size || 0,
        })),
      };
    });
}

function fileSignature(stat) {
  return { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size };
}

function sameSignature(entry, signature) {
  return (
    entry &&
    entry.mtimeMs === signature.mtimeMs &&
    entry.ctimeMs === signature.ctimeMs &&
    entry.size === signature.size
  );
}

async function scanWithReport(mediaDataDir, files, _legacyThreshold, { onProgress } = {}) {
  void _legacyThreshold;
  const cache = loadHashes();
  const seenRel = new Set();
  const hashed = [];
  const pending = [];
  const fileStates = {};
  const failedUrls = [];
  let processed = 0;
  let cached = 0;
  let newlyHashed = 0;
  const progress = () =>
    notifyProgress(onProgress, {
      processed,
      total: files.length,
      hashed: hashed.length,
      skipped: failedUrls.length,
      cached,
      newlyHashed,
      failed: failedUrls.length,
    });

  // Reuse the complete fingerprint index first, then read only new or changed
  // content. New hashes are grouped with cached hashes, never just this batch.
  for (const file of files) {
    const rel = urlToRel(file.url);
    const absPath = rel && path.resolve(mediaDataDir, rel);
    if (!rel || !absPath.startsWith(path.resolve(mediaDataDir) + path.sep)) {
      failedUrls.push(file.url || 'Unknown media');
      processed++;
      continue;
    }
    seenRel.add(rel);
    try {
      const signature = fileSignature(fs.statSync(absPath));
      fileStates[rel] = signature;
      const entry = cache[rel];
      if (sameSignature(entry, signature) && entry.sha256) {
        hashed.push({ ...file, sha256: entry.sha256, size: signature.size });
        cached++;
        processed++;
      } else {
        delete cache[rel];
        pending.push({ file, rel, absPath, signature });
      }
    } catch {
      delete cache[rel];
      failedUrls.push(file.url);
      processed++;
    }
    if ((hashed.length + pending.length + failedUrls.length) % 25 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  for (const rel of Object.keys(cache)) {
    if (!seenRel.has(rel)) delete cache[rel];
  }
  saveHashes(cache);
  progress();

  let sinceCheckpoint = 0;
  let checkpointAt = Date.now();
  for (const { file, rel, absPath, signature } of pending) {
    const sha256 = await hashContentFile(absPath);
    let unchanged = false;
    try {
      unchanged = sameSignature(signature, fileSignature(fs.statSync(absPath)));
    } catch {
      /* Removed during hashing: retry on the next scan. */
    }
    if (sha256 && unchanged) {
      cache[rel] = { sha256, ...signature };
      hashed.push({ ...file, sha256, size: signature.size });
      newlyHashed++;
    } else {
      failedUrls.push(file.url);
    }
    processed++;
    sinceCheckpoint++;
    // Bound lost work on interruption without rewriting SQLite for every file.
    if (sinceCheckpoint >= 25 || Date.now() - checkpointAt >= 2000) {
      saveHashes(cache);
      sinceCheckpoint = 0;
      checkpointAt = Date.now();
    }
    progress();
  }
  saveHashes(cache);
  const groups = groupHashedFiles(hashed);
  const recoverableBytes = groups.reduce(
    (total, group) => total + group.files.slice(1).reduce((bytes, file) => bytes + file.size, 0),
    0,
  );
  return {
    groups,
    total: files.length,
    hashed: hashed.length,
    skipped: failedUrls.length,
    failedUrls,
    cached,
    newlyHashed,
    failed: failedUrls.length,
    recoverableBytes,
    scannedAt: new Date().toISOString(),
    fileStates,
  };
}

async function scanAndGroup(mediaDataDir, files) {
  return (await scanWithReport(mediaDataDir, files)).groups;
}

function publicScanReport(report) {
  return {
    groups: report.groups,
    total: report.total,
    hashed: report.hashed,
    skipped: report.skipped,
    failedUrls: report.failedUrls,
    scannedAt: report.scannedAt,
    cached: report.cached,
    newlyHashed: report.newlyHashed,
    failed: report.failed,
    recoverableBytes: report.recoverableBytes,
  };
}

function saveScanReport(report) {
  sqliteStore.set('dedup-report', { version: SCAN_RESULT_VERSION, ...report });
}

function currentFileStates(mediaDataDir, files) {
  const states = {};
  for (const file of files) {
    const rel = urlToRel(file.url);
    if (!rel) continue;
    try {
      states[rel] = fileSignature(fs.statSync(path.join(mediaDataDir, rel)));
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
    const saved = sqliteStore.importJson('dedup-report', RESULT_FILE, null);
    if (!saved) return null;
    if (
      saved?.version !== SCAN_RESULT_VERSION ||
      !Array.isArray(saved.groups) ||
      !Array.isArray(saved.failedUrls) ||
      !Number.isInteger(saved.total) ||
      !Number.isInteger(saved.hashed) ||
      !Number.isInteger(saved.skipped) ||
      typeof saved.scannedAt !== 'string' ||
      !Number.isInteger(saved.cached) ||
      !Number.isInteger(saved.newlyHashed) ||
      !Number.isInteger(saved.failed) ||
      !Number.isFinite(saved.recoverableBytes) ||
      saved.recoverableBytes < 0 ||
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
  sqliteStore.remove('dedup-report');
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
