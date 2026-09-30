'use strict';
const fs = require('fs');
const path = require('path');
const dedup = require('./dedupScanner');
const store = require('./sqliteStore');

function signature(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

// Compare every member against its group's anchor to avoid similarity chains.
function bitCount(value) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function groupShots(files, threshold) {
  const groups = [];
  for (const original of files) {
    const file = {
      ...original,
      high: parseInt(original.hash.slice(0, 8), 16),
      low: parseInt(original.hash.slice(8), 16),
    };
    const group = groups.find(
      (items) =>
        items[0].type === file.type &&
        bitCount(items[0].high ^ file.high) + bitCount(items[0].low ^ file.low) <= threshold,
    );
    if (group) group.push(file);
    else groups.push([file]);
  }
  return groups
    .filter((items) => items.length > 1)
    .map((items) => ({
      files: items.map((file) => ({
        url: file.url,
        type: file.type,
        distance: dedup.hammingDistance(items[0].hash, file.hash),
      })),
    }));
}

async function scan(files, root, threshold, progress) {
  root = fs.realpathSync(root);
  const cache = store.get('similar-shots-hashes') || {};
  const next = {};
  const hashed = [];
  let done = 0;
  let reused = 0;
  let failed = 0;
  for (const file of files) {
    const rel = dedup._private.urlToRel(file.url);
    const location = rel && path.resolve(root, rel);
    try {
      if (!location || !location.startsWith(root + path.sep)) throw new Error('Invalid path');
      if (!fs.realpathSync(location).startsWith(root + path.sep))
        throw new Error('File outside library');
      const before = signature(fs.statSync(location));
      const cached = cache[rel];
      let hash;
      if (cached?.signature === before && /^[a-f0-9]{16}$/.test(cached.hash)) {
        hash = cached.hash;
        reused++;
      } else {
        hash = await (file.type === 'video'
          ? dedup.hashVideoFile(location)
          : dedup.hashImageFile(location));
      }
      if (!hash || signature(fs.statSync(location)) !== before)
        throw new Error('File changed or unreadable');
      next[rel] = { hash, signature: before };
      hashed.push({ url: file.url, type: file.type, hash });
    } catch {
      failed++;
    }
    done++;
    if (done % 25 === 0) store.set('similar-shots-hashes', { ...cache, ...next });
    progress({ done, total: files.length, reused, failed });
    // Yield even on cache hits so polling and normal requests remain responsive.
    if (done % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  store.set('similar-shots-hashes', next);
  const groups = groupShots(hashed, threshold);
  return { done, total: files.length, reused, failed, threshold, groups };
}
module.exports = { scan, groupShots };
