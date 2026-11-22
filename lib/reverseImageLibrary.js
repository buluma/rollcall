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

function createReverseImageLibrary({
  mediaDataDir,
  scanMediaDir,
  isVaultUnlocked,
  vault = vaultStore,
  storage = sqliteStore,
  // url -> stored CLIP vector (clipIndex.vectorFor) or null. Optional.
  clipVectorFor = () => null,
}) {
  const cache = new Map();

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
            const cached = cache.get(location);
            if (cached?.signature === signature) fingerprint = cached.fingerprint;
            else {
              fingerprint = await fingerprintImage(location, { includeFaces: false });
              const after = fs.statSync(location);
              if (`${after.size}:${after.mtimeMs}:${after.ctimeMs}` !== signature)
                throw new Error('Media changed during indexing');
              cache.set(location, { signature, fingerprint });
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
    const current = new Set(
      candidates.map((file) => {
        const rel =
          typeof file.url === 'string' && file.url.startsWith('/media-files/')
            ? urlToRel(file.url)
            : null;
        return rel ? path.resolve(root, rel) : '';
      }),
    );
    for (const key of cache.keys()) if (!current.has(key)) cache.delete(key);
    return { records: filterVisible(req, records), skipped };
  }
  return { list, filterVisible };
}

module.exports = { createReverseImageLibrary };
