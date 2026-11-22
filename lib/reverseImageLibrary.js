'use strict';

const fs = require('fs');
const path = require('path');
const { fingerprintImage } = require('./reverseImageIndex');
const sqliteStore = require('./sqliteStore');
const vaultStore = require('./vaultStore');

function urlToRel(url) {
  try {
    return decodeURIComponent(url.slice('/media-files/'.length));
  } catch {
    return null;
  }
}

const FINGERPRINT_NAMESPACE = 'reverse-image-fingerprints';

// Library image fingerprints (sha256 + dHash) keyed by the file's path
// relative to the media dir, valid while its size/mtime/ctime signature
// matches. Hashing ~2k images took 15-25 s on the first search after every
// restart (RC-46); with a persistent store only new or changed files are
// hashed. Pass no store for a cache that lives as long as the process.
function createFingerprintCache(store = null) {
  let rows = null;
  function load() {
    if (rows) return rows;
    rows = new Map();
    for (const row of store ? store.listAll(FINGERPRINT_NAMESPACE) : []) {
      if (row && typeof row.rel === 'string') rows.set(row.rel, row);
    }
    return rows;
  }
  return {
    get(rel, signature) {
      const row = load().get(rel);
      return row && row.signature === signature
        ? { sha256: row.sha256, dhash: row.dhash, faces: [] }
        : null;
    },
    set(rel, signature, fingerprint) {
      const row = { rel, signature, sha256: fingerprint.sha256, dhash: fingerprint.dhash };
      store?.set(FINGERPRINT_NAMESPACE, row, rel);
      load().set(rel, row);
    },
    // `keep` holds every file still in the media dir, vaulted or not, so a
    // locked-vault search doesn't throw away vaulted files' fingerprints.
    prune(keep) {
      for (const rel of [...load().keys()]) {
        if (keep.has(rel)) continue;
        store?.remove(FINGERPRINT_NAMESPACE, rel);
        load().delete(rel);
      }
    },
  };
}

function createReverseImageLibrary({
  mediaDataDir,
  scanMediaDir,
  isVaultUnlocked,
  vault = vaultStore,
  storage = sqliteStore,
  // url -> stored CLIP vector (clipIndex.vectorFor) or null. Optional.
  clipVectorFor = () => null,
  fingerprintCache = createFingerprintCache(),
  fingerprintFn = fingerprintImage,
}) {
  function filterVisible(req, records) {
    if (isVaultUnlocked(req)) return records;
    const decorated = vault.decorate(records.map((record) => ({ url: record.mediaUrl })));
    return records.filter((_record, index) => !decorated[index].vaultId);
  }

  async function list(req, includeFaces) {
    const files = [];
    scanMediaDir(mediaDataDir, mediaDataDir, files);
    const root = fs.realpathSync(mediaDataDir);
    const candidates = vault
      .decorate(files)
      .filter((file) => !file.vaultId || isVaultUnlocked(req));
    const facesByUrl = new Map();
    if (includeFaces) {
      const index = storage.readFaceIndex(['faces']);
      for (const face of index?.faces || []) {
        if (!facesByUrl.has(face.mediaUrl)) facesByUrl.set(face.mediaUrl, []);
        facesByUrl.get(face.mediaUrl).push({
          embedding: face.embedding,
          region: { x: face.x, y: face.y, w: face.w, h: face.h },
        });
      }
    }
    const records = [];
    let skipped = 0;
    let cursor = 0;
    async function worker() {
      while (cursor < candidates.length) {
        const file = candidates[cursor++];
        const rel =
          typeof file.url === 'string' && file.url.startsWith('/media-files/')
            ? urlToRel(file.url)
            : null;
        if (!rel || path.isAbsolute(rel)) {
          skipped++;
          continue;
        }
        const location = path.resolve(root, rel);
        try {
          if (
            !location.startsWith(root + path.sep) ||
            !fs.realpathSync(location).startsWith(root + path.sep)
          )
            throw new Error('Invalid media path');
          const stat = fs.statSync(location);
          if (!stat.isFile()) throw new Error('Not a file');
          const signature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
          let fingerprint = null;
          if (file.type === 'image') {
            fingerprint = fingerprintCache.get(rel, signature);
            if (!fingerprint) {
              fingerprint = await fingerprintFn(location, { includeFaces: false });
              const after = fs.statSync(location);
              if (`${after.size}:${after.mtimeMs}:${after.ctimeMs}` !== signature)
                throw new Error('Media changed during indexing');
              fingerprintCache.set(rel, signature, fingerprint);
            }
          }
          const faces = facesByUrl.get(file.url) || [];
          const clip = clipVectorFor(file.url) || null;
          if (!fingerprint && !faces.length && !clip) continue;
          records.push({
            authorized: true,
            sourceUrl: file.sourceUrl || file.url,
            libraryRel: rel,
            mediaUrl: file.url,
            mediaType: file.type,
            context: { caption: file.description || '', postedAt: file.createdAt || null },
            ...(fingerprint || {}),
            faces,
            clip,
          });
        } catch {
          skipped++;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker));
    fingerprintCache.prune(
      new Set(
        files
          .map((file) =>
            typeof file.url === 'string' && file.url.startsWith('/media-files/')
              ? urlToRel(file.url)
              : null,
          )
          .filter(Boolean),
      ),
    );
    return { records: filterVisible(req, records), skipped };
  }
  return { list, filterVisible };
}

module.exports = { createReverseImageLibrary, createFingerprintCache, FINGERPRINT_NAMESPACE };
