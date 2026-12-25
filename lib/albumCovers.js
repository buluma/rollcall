'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const logger = require('./logger');
const sqliteStore = require('./sqliteStore');
const { extractHashtags, canonicalTag } = require('./hashtags');

// Image dimensions are needed to distinguish a complete face from one cut by
// the edge. Cache only metadata, and invalidate it when the source changes.
const metadataCache = new Map();
const MAX_CACHE = 4096;
// Measuring every candidate again after a restart kept the first album list
// waiting for over a minute, so the cache is also stored in the database.
const SIZES_NAMESPACE = 'album-cover-sizes';
let sizesLoaded = false;
let sizesChanged = false;

function loadStoredSizes() {
  if (sizesLoaded) return;
  for (const [key, size] of sqliteStore.get(SIZES_NAMESPACE) || []) metadataCache.set(key, size);
  sizesLoaded = true;
}

// Called once per album list, not per file: each write replaces the stored
// cache and makes the readers that watch the database read again.
function storeSizes() {
  if (!sizesChanged) return;
  sizesChanged = false;
  try {
    sqliteStore.set(SIZES_NAMESPACE, [...metadataCache]);
  } catch (err) {
    // The sizes are still in memory, so the album list itself is not affected.
    sizesChanged = true;
    logger.warn(`[albumCovers] could not store media sizes: ${err.message}`);
  }
}
// Bound expensive probes across overlapping album requests, not per request.
let activeProbes = 0;
const probeQueue = [];
const pendingDimensions = new Map();
async function withProbeSlot(work) {
  if (activeProbes >= 2) await new Promise((resolve) => probeQueue.push(resolve));
  else activeProbes++;
  try {
    return await work();
  } finally {
    const next = probeQueue.shift();
    if (next) next();
    else activeProbes--;
  }
}

async function readDimensions(root, url, type) {
  try {
    if (!url.startsWith('/media-files/')) return null;
    const rel = decodeURIComponent(url.slice('/media-files/'.length));
    const realRoot = await fs.promises.realpath(root);
    const file = await fs.promises.realpath(path.resolve(root, rel));
    if (!file.startsWith(realRoot + path.sep)) return null;
    const stat = await fs.promises.stat(file);
    const cacheKey = `${type}:${file}:${stat.mtimeMs}:${stat.size}`;
    if (metadataCache.has(cacheKey)) return metadataCache.get(cacheKey);
    if (pendingDimensions.has(cacheKey)) return await pendingDimensions.get(cacheKey);
    const pending = withProbeSlot(async () => {
      let size;
      if (type === 'video') {
        const { stdout } = await execFileAsync(
          'ffprobe',
          [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=width,height:stream_tags=rotate:stream_side_data=rotation',
            '-of',
            'json',
            file,
          ],
          { timeout: 10000, maxBuffer: 1024 * 1024 },
        );
        const stream = JSON.parse(stdout).streams?.[0];
        const rotation = Number(
          stream?.side_data_list?.find((entry) => entry.rotation != null)?.rotation ??
            stream?.tags?.rotate ??
            0,
        );
        if (
          !stream?.width ||
          !stream?.height ||
          !Number.isFinite(rotation) ||
          Math.abs(rotation) % 90 !== 0
        )
          size = null;
        else
          size =
            Math.abs(rotation) % 180 === 90
              ? { width: stream.height, height: stream.width }
              : { width: stream.width, height: stream.height };
      } else {
        const metadata = await sharp(file).metadata();
        // Detection coordinates may not match EXIF-rotated display dimensions.
        size =
          metadata.width && metadata.height && (!metadata.orientation || metadata.orientation === 1)
            ? { width: metadata.width, height: metadata.height }
            : null;
      }
      if (metadataCache.size >= MAX_CACHE) metadataCache.delete(metadataCache.keys().next().value);
      metadataCache.set(cacheKey, size);
      sizesChanged = true;
      return size;
    });
    pendingDimensions.set(cacheKey, pending);
    try {
      return await pending;
    } finally {
      if (pendingDimensions.get(cacheKey) === pending) pendingDimensions.delete(cacheKey);
    }
  } catch {
    return null;
  }
}

function visibleFaces(faces, size) {
  if (!size || !faces.length) return false;
  return faces.every(
    ({ x, y, w, h, score }) =>
      [x, y, w, h, score].every(Number.isFinite) &&
      score >= 0.5 &&
      w >= 24 &&
      h >= 24 &&
      x > size.width * 0.01 &&
      y > size.height * 0.01 &&
      x + w < size.width * 0.99 &&
      y + h < size.height * 0.99,
  );
}

// Prefer promising files first and stop per tag once no remaining candidate
// can beat the best valid face. The shared queue bounds image/video probes.
async function albumFaceMetadata(root, files, faceMap, selectedUrls = []) {
  loadStoredSizes();
  const byTag = new Map();
  const byUrl = new Map(files.map((file) => [file.url, file]));
  const usable = Object.create(null);
  const sizes = Object.create(null);
  const frames = Object.create(null);
  const score = (faces) =>
    Math.max(-1, ...faces.map((f) => Number(f.qualityScore ?? f.score) || 0));
  for (const file of files) {
    const faces = faceMap[file.url];
    if (!faces?.length) continue;
    for (const tag of new Set(extractHashtags(file.description).map(canonicalTag))) {
      if (!byTag.has(tag)) byTag.set(tag, []);
      byTag.get(tag).push({ file, upper: score(faces) });
    }
  }

  let active = 0;
  const waiting = [];
  const probes = new Map();
  async function evaluate(file) {
    if (!probes.has(file.url)) {
      const probe = (async () => {
        if (active >= 8) await new Promise((resolve) => waiting.push(resolve));
        else active++;
        try {
          const size = await readDimensions(root, file.url, file.type);
          const groups = new Map();
          for (const face of faceMap[file.url] || []) {
            const frame = file.type === 'video' ? face.frameSec : null;
            if (file.type === 'video' && (!Number.isFinite(frame) || frame < 0 || frame > 1000000))
              continue;
            if (!groups.has(frame)) groups.set(frame, []);
            groups.get(frame).push(face);
          }
          const valid = [...groups.entries()].filter(([, faces]) => visibleFaces(faces, size));
          valid.sort((a, b) => score(b[1]) - score(a[1]));
          if (!valid.length) return -1;
          usable[file.url] = valid[0][1];
          sizes[file.url] = size;
          if (valid[0][0] !== null) frames[file.url] = valid[0][0];
          return score(valid[0][1]);
        } finally {
          const next = waiting.shift();
          if (next) next();
          else active--;
        }
      })();
      probes.set(file.url, probe);
    }
    return probes.get(file.url);
  }
  await Promise.all([
    ...[...byTag.values()].map(async (candidates) => {
      candidates.sort((a, b) => b.upper - a.upper);
      let best = -1;
      for (const { file, upper } of candidates) {
        if (best >= upper) break;
        best = Math.max(best, await evaluate(file));
      }
    }),
    ...selectedUrls
      .map((url) => byUrl.get(url))
      .filter((file) => file && faceMap[file.url]?.length)
      .map(evaluate),
  ]);
  storeSizes();
  return { usable, sizes, frames };
}

module.exports = { albumFaceMetadata, visibleFaces };
