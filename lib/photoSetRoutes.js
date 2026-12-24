'use strict';

// Photo sets, mounted by createFaceRoutes under /photo-sets: the photos
// lib/photoSetPicker.js finds in one library video, held for approval and
// saved as ordinary library files. One set exists at a time, in memory only,
// so nothing of an unapproved set (or of a Vault video) is left on disk.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const logger = require('./logger');
const mediaMeta = require('./mediaMeta');
const vaultStore = require('./vaultStore');

const PREVIEW_WIDTH = 480;
// Keeps saved names well under the 255-byte limit, whatever the script.
const MAX_STEM_LENGTH = 40;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {object} router
 * @param {object} deps
 * @param {string} deps.mediaDataDir
 * @param {Map<string, string>} deps.mediaExts - extension -> 'image' | 'video'.
 * @param {typeof import('./photoSetPicker').pickPhotos} deps.pickPhotos
 * @param {(req: object, url: string) => boolean} deps.canSee - false for vaulted media while locked.
 * @param {(files: object[]) => void} deps.enqueueScan - queues saved photos for face indexing.
 */
function registerPhotoSetRoutes(
  router,
  { mediaDataDir, mediaExts, pickPhotos, canSee, enqueueScan },
) {
  let current = null;

  const handle = (fn) => (req, res) => {
    try {
      fn(req, res);
    } catch (err) {
      if (!(err instanceof RequestError)) logger.error(`[photoSets] ${err.message}`);
      res.status(err.status || 500).json({ error: err.message });
    }
  };

  function videoFor(req, url) {
    const rel = vaultStore.relFromUrl(url);
    if (!rel || mediaExts.get(path.extname(rel).toLowerCase()) !== 'video')
      throw new RequestError(400, 'url must be a library video');
    if (!canSee(req, url)) throw new RequestError(403, 'Vault locked');
    return rel;
  }

  // Follows symlinks, so a link inside the library cannot lead out of it.
  function realVideoPath(rel) {
    const file = path.join(mediaDataDir, rel);
    if (!fs.existsSync(file)) throw new RequestError(404, 'video not found');
    if (!fs.realpathSync(file).startsWith(fs.realpathSync(mediaDataDir) + path.sep))
      throw new RequestError(400, 'url must be a library video');
    return file;
  }

  function describe({ id, state, done, total, error, photos }) {
    return {
      id,
      state,
      done,
      total,
      error,
      photos: photos.map(({ sec, preview }) => ({ sec, preview })),
    };
  }

  async function run(set, file) {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-photo-set-'));
    try {
      const { photos } = await pickPhotos(file, outDir, {
        signal: set.controller.signal,
        onProgress: ({ done, total }) => Object.assign(set, { done, total }),
      });
      set.photos = await Promise.all(
        photos.map(async (photo) => {
          const image = fs.readFileSync(photo.path);
          const preview = await sharp(image)
            .resize({ width: PREVIEW_WIDTH, withoutEnlargement: true })
            .jpeg()
            .toBuffer();
          return {
            sec: photo.sec,
            image,
            preview: `data:image/jpeg;base64,${preview.toString('base64')}`,
          };
        }),
      );
      set.state = 'ready';
    } catch (err) {
      if (set.controller.signal.aborted) return;
      logger.warn(`[photoSets] could not make a photo set: ${err.message}`);
      set.state = 'failed';
      set.error = err.message;
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  function setById(req) {
    if (!current || current.id !== req.params.id) throw new RequestError(404, 'not found');
    videoFor(req, current.url);
    return current;
  }

  // Vault membership and metadata come first and the finished file is renamed
  // into place last: a scan can run at any moment, and must never see a photo
  // from a Vault video as ordinary Library media.
  function savePhoto(set, photo, { rel, vaulted, meta, createdAt }, undo) {
    const stem = Array.from(path.basename(rel, path.extname(rel)))
      .slice(0, MAX_STEM_LENGTH)
      .join('')
      .replace(/[^\p{L}\p{N}._-]+/gu, '_')
      .replace(/^\.+/, '_');
    const name = `${stem}-${photo.sec.toFixed(2)}s-${crypto.randomUUID()}.jpg`;
    const photoRel = path.posix.join(path.posix.dirname(rel), name);
    const destination = path.join(mediaDataDir, photoRel);
    const partial = `${destination}.partial`;
    undo.push(() => {
      fs.rmSync(partial, { force: true });
      fs.rmSync(destination, { force: true });
      mediaMeta.deleteMediaMeta(photoRel);
      const item = vaultStore.findByRel(photoRel);
      if (item) vaultStore.removeItem(item.id);
    });

    fs.writeFileSync(partial, photo.image);
    const file = { storageName: photoRel, type: 'image', size: photo.image.length };
    let vaultId = vaulted
      ? vaultStore.createItem({
          ...file,
          originalName: name,
          sha256: crypto.createHash('sha256').update(photo.image).digest('hex'),
        }).id
      : null;
    if (meta?.authorHandle)
      vaultId = vaultStore.captureAuthoredMedia(file, meta.authorHandle) || vaultId;
    const now = Math.floor(Date.now() / 1000);
    // Not copied from the video: its post id and source URL (deleting a photo
    // would block the post from downloads) and its avatar file (deleting a
    // photo would delete it).
    mediaMeta.recordImport(
      photoRel,
      {
        method: 'photo-set',
        arrivedAt: now,
        importJobId: set.id,
        originalName: path.basename(rel),
        sourceUrl: meta?.provenance?.sourceUrl || meta?.sourceUrl,
        sourceAccount: meta?.provenance?.sourceAccount || meta?.authorHandle,
      },
      {
        createdAt,
        // Approving the photo was its review.
        inboxReviewedAt: now,
        ...(meta?.author ? { author: meta.author } : {}),
        ...(meta?.authorHandle ? { authorHandle: meta.authorHandle } : {}),
      },
    );
    fs.renameSync(partial, destination);
    return {
      url: vaultStore.urlFromRel(photoRel),
      type: 'image',
      ...(vaultId ? { vaultId } : {}),
      ...(meta?.authorHandle ? { sourceHandle: meta.authorHandle } : {}),
    };
  }

  router.get(
    '/photo-sets',
    handle((req, res) => {
      const { url } = req.query;
      videoFor(req, url);
      res.json({ set: current?.url === url ? describe(current) : null });
    }),
  );

  router.post(
    '/photo-sets',
    handle((req, res) => {
      const url = req.body?.url;
      const file = realVideoPath(videoFor(req, url));
      if (current?.state === 'running') {
        if (current.url !== url)
          throw new RequestError(
            409,
            'Another photo set is being made. Try again when it is done.',
          );
        return res.status(202).json({ set: describe(current) });
      }
      current = {
        id: crypto.randomUUID(),
        url,
        state: 'running',
        done: 0,
        total: 0,
        error: null,
        photos: [],
        controller: new AbortController(),
      };
      void run(current, file);
      res.status(202).json({ set: describe(current) });
    }),
  );

  router.post(
    '/photo-sets/:id/save',
    handle((req, res) => {
      const set = setById(req);
      if (set.state !== 'ready') throw new RequestError(409, 'The photo set is not ready');
      const chosen = req.body?.photos;
      if (
        !Array.isArray(chosen) ||
        !chosen.length ||
        new Set(chosen).size !== chosen.length ||
        chosen.some((index) => !Number.isInteger(index) || !set.photos[index])
      )
        throw new RequestError(400, 'photos must list the positions of the photos to save');

      const rel = vaultStore.relFromUrl(set.url);
      const file = realVideoPath(rel);
      const meta = mediaMeta.getMediaMeta(rel);
      const source = {
        rel,
        meta,
        vaulted: vaultStore.isVaulted(rel),
        createdAt: meta?.createdAt || Math.floor(fs.statSync(file).mtimeMs / 1000),
      };
      const undo = [];
      let saved;
      try {
        saved = chosen.map((index) => savePhoto(set, set.photos[index], source, undo));
      } catch (err) {
        for (const step of undo) step();
        throw err;
      }
      current = null;
      enqueueScan(saved);
      res.status(201).json({
        saved: saved.map(({ url }) => ({ url })),
        vaulted: saved.every(({ url }) => vaultStore.isVaulted(vaultStore.relFromUrl(url))),
      });
    }),
  );

  router.delete(
    '/photo-sets/:id',
    handle((req, res) => {
      setById(req).controller.abort();
      current = null;
      res.json({ ok: true });
    }),
  );
}

module.exports = { registerPhotoSetRoutes };
