'use strict';
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const dedup = require('./dedupScanner');
const store = require('./sqliteStore');
const mediaMeta = require('./mediaMeta');
const { Worker } = require('node:worker_threads');
const thumbnailer = require('./thumbnailer');
const { groupShots } = require('./similarShotGroups');
const { PREVIEW_SIZE, VECTOR_LENGTH, joinEditedCopies } = require('./editedCopyMatch');

function signature(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** The hashes that scans stored, as { hash, signature } by path. Some may be out of date. */
function storedHashes(root) {
  return store.get('similar-shots-hashes', fs.realpathSync(root)) || {};
}

// Compare every member against its group's anchor to avoid similarity chains.
// With `clipVectorFor` (url -> stored CLIP vector or null), pictures that look
// alike to CLIP are also checked for crops, mirrors and edits. Files without a
// vector are compared by hash only.
async function scan(
  files,
  root,
  threshold,
  progress,
  signal,
  { clipVectorFor = null, thumbsDir } = {},
) {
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
  const counts = { reused, failed };
  progress({ done, total: files.length, ...counts, phase: 'comparing' });
  const shots = await runInWorker({ task: 'group', files: hashed, threshold }, signal);
  const groups = clipVectorFor
    ? await addEditedCopies(shots, hashed, { root, clipVectorFor, thumbsDir, signal }, (state) =>
        progress({ ...state, ...counts }),
      )
    : shots;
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

// A small greyscale copy of the grid thumbnail, which is also what the CLIP
// vector was made from. Reads the cached thumbnail, so originals and videos
// are not decoded again. Null when there is none to be had.
async function readPreview(file, root, thumbsDir) {
  const rel = dedup._private.urlToRel(file.url);
  const thumbUrl = await thumbnailer.getOrCreateThumb(
    path.join(root, rel),
    rel,
    file.type,
    thumbsDir,
  );
  if (!thumbUrl) return null;
  try {
    return await sharp(path.join(thumbsDir, path.basename(thumbUrl)))
      .greyscale()
      .resize(PREVIEW_SIZE, PREVIEW_SIZE, { fit: 'fill' })
      .raw()
      .toBuffer();
  } catch {
    return null;
  }
}

async function proposePairs(picked, clipVectorFor, signal, progress) {
  const vectors = new Float32Array(
    new SharedArrayBuffer(picked.length * VECTOR_LENGTH * Float32Array.BYTES_PER_ELEMENT),
  );
  picked.forEach(({ file }, index) => vectors.set(clipVectorFor(file.url), index * VECTOR_LENGTH));
  const types = picked.map(({ file }) => file.type);
  const report = (done) =>
    progress({ done, total: picked.length, phase: 'finding possible copies' });
  report(0);
  return runInWorker({ task: 'candidates', vectors, types }, signal, report);
}

async function addEditedCopies(
  groups,
  hashed,
  { root, clipVectorFor, thumbsDir = mediaMeta.THUMBS_DIR, signal },
  progress,
) {
  // One picture stands for each group, so a burst is not checked shot by shot.
  const groupOf = new Map();
  for (const { files } of groups) for (const file of files) groupOf.set(file.url, files);
  const sets = [];
  for (const file of hashed) {
    const members = groupOf.get(file.url);
    if (!members) sets.push([{ ...file, distance: 0 }]);
    else if (members[0].url === file.url) sets.push(members);
  }
  const picked = [];
  sets.forEach((members, set) => {
    const file = members.find(({ url }) => clipVectorFor(url)?.length === VECTOR_LENGTH);
    if (file) picked.push({ set, file });
  });
  const pairs = await proposePairs(picked, clipVectorFor, signal, progress);
  if (!pairs.length) return groups;

  // Shared with the worker, as are the vectors: a large library's take over
  // 100 MB. An unreadable preview stays blank, and a blank one matches nothing.
  const size = PREVIEW_SIZE * PREVIEW_SIZE;
  const previews = new Uint8Array(new SharedArrayBuffer(picked.length * size));
  const needed = [...new Set(pairs)];
  let done = 0;
  for (const index of needed) {
    if (signal?.aborted) throw new Error('Scan cancelled');
    const preview = await readPreview(picked[index].file, root, thumbsDir);
    if (preview) previews.set(preview, index * size);
    progress({ done: ++done, total: needed.length, phase: 'reading possible copies' });
  }
  const total = pairs.length / 2;
  const phase = 'checking possible copies';
  progress({ done: 0, total, phase });
  const matches = await runInWorker({ task: 'verify', previews, pairs }, signal, (checked) =>
    progress({ done: checked, total, phase }),
  );
  return joinEditedCopies(
    sets,
    matches.map(({ a, b, mirrored }) => ({ a: picked[a].set, b: picked[b].set, mirrored })),
    new Map(hashed.map((file) => [file.url, file.hash])),
  );
}

function runInWorker(workerData, signal, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'similarShotsWorker.js'), { workerData });
    const abort = () => {
      worker.terminate();
      reject(new Error('Scan cancelled'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    worker.on('message', (message) => {
      if ('result' in message) resolve(message.result);
      else if (!signal?.aborted) onProgress?.(message.progress);
    });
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
module.exports = { scan, groupShots, loadReport, signature, storedHashes };
