'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { extractHashtags } = require('./hashtags');

// Image dimensions are needed to distinguish a complete face from one cut by
// the edge. Cache only metadata, and invalidate it when the source changes.
const metadataCache = new Map();
const MAX_CACHE = 4096;

async function readDimensions(root, url) {
  try {
    if (!url.startsWith('/media-files/')) return null;
    const rel = decodeURIComponent(url.slice('/media-files/'.length));
    const realRoot = await fs.promises.realpath(root);
    const file = await fs.promises.realpath(path.resolve(root, rel));
    if (!file.startsWith(realRoot + path.sep)) return null;
    const stat = await fs.promises.stat(file);
    const cacheKey = `${file}:${stat.mtimeMs}:${stat.size}`;
    if (metadataCache.has(cacheKey)) return metadataCache.get(cacheKey);
    const metadata = await sharp(file).metadata();
    // Detection coordinates may not match the EXIF-rotated display dimensions.
    const size =
      metadata.width && metadata.height && (!metadata.orientation || metadata.orientation === 1)
        ? { width: metadata.width, height: metadata.height }
        : null;
    if (metadataCache.size >= MAX_CACHE) metadataCache.delete(metadataCache.keys().next().value);
    metadataCache.set(cacheKey, size);
    return size;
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

// A bounded worker pool avoids opening every indexed image at once.
async function albumFaceMetadata(root, files, faceMap) {
  const candidates = files.filter(
    (file) => faceMap[file.url]?.length && extractHashtags(file.description).length,
  );
  const usable = Object.create(null);
  const sizes = Object.create(null);
  let next = 0;
  async function worker() {
    while (next < candidates.length) {
      const file = candidates[next++];
      const size = await readDimensions(root, file.url);
      if (visibleFaces(faceMap[file.url], size)) {
        usable[file.url] = faceMap[file.url];
        sizes[file.url] = size;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, worker));
  return { usable, sizes };
}

module.exports = { albumFaceMetadata, visibleFaces };
