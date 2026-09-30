'use strict';
const fs = require('fs');
const path = require('path');
const dedup = require('./dedupScanner');
const store = require('./sqliteStore');
const { Worker } = require('node:worker_threads');
const { groupShots } = require('./similarShotGroups');

function signature(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

// Compare every member against its group's anchor to avoid similarity chains.
async function scan(files, root, threshold, progress, signal) {
  root = fs.realpathSync(root);
  const cache = store.get('similar-shots-hashes', root) || {};
  let dirty = 0;
  const next = {};
  const hashed = [];
  let done = 0;
  let reused = 0;
  let failed = 0;
  for (const file of files) {
    if (signal?.aborted) throw new Error('Scan cancelled');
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
        dirty++;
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
    if (dirty >= 25) {
      store.set('similar-shots-hashes', { ...cache, ...next }, root);
      Object.assign(cache, next);
      dirty = 0;
    }
    progress({ done, total: files.length, reused, failed, phase: 'hashing' });
    // Yield even on cache hits so polling and normal requests remain responsive.
    if (done % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  if (signal?.aborted) throw new Error('Scan cancelled');
  if (dirty || Object.keys(cache).some((key) => !next[key]))
    store.set('similar-shots-hashes', next, root);
  progress({ done, total: files.length, reused, failed, phase: 'comparing' });
  const groups = await compareInWorker(hashed, threshold, signal);
  const report = {
    done,
    total: files.length,
    reused,
    failed,
    threshold,
    groups,
    completedAt: new Date().toISOString(),
  };
  store.set('similar-shots-report', report, root);
  return report;
}
function compareInWorker(files, threshold, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'similarShotsWorker.js'), {
      workerData: { files, threshold },
    });
    const abort = () => {
      worker.terminate();
      reject(new Error('Scan cancelled'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      signal?.removeEventListener('abort', abort);
      if (code !== 0) reject(new Error('Comparison worker stopped'));
    });
    if (signal?.aborted) abort();
  });
}
function loadReport(root) {
  const report = store.get('similar-shots-report', fs.realpathSync(root));
  return report && Array.isArray(report.groups) ? report : null;
}
module.exports = { scan, groupShots, loadReport };
