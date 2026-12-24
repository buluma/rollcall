'use strict';

// Photo sets, mounted by createFaceRoutes under /photo-sets: the photos
// lib/photoSetPicker.js finds in one library video, held for approval and
// saved as ordinary library files. Sets are made one at a time and wait in a
// queue for their turn. They exist in memory only, so nothing of an unapproved
// set (or of a Vault video) is left on disk.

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
// Finished sets keep up to 20 full-size photos each in memory.
const MAX_SETS = 10;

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
 * @param {(req: object) => boolean} deps.isVaultUnlocked
 * @param {(files: object[]) => void} deps.enqueueScan - queues saved photos for face indexing.
 */
function registerPhotoSetRoutes(
  router,
  { mediaDataDir, mediaExts, pickPhotos, isVaultUnlocked, enqueueScan },
) {
  // Oldest first, at most one per video; a set leaves when it is saved or discarded.
  let sets = [];
  let making = false;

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
    if (vaultStore.isVaulted(rel) && !isVaultUnlocked(req))
      throw new RequestError(403, 'Vault locked');
    return rel;
  }

  // Only the file's own name counts. The Vault is keyed by it, so another name
  // for the same file (a symlink, or other letter case on a case-insensitive
  // disk) would get around the lock, or lead out of the library.
  function realVideoPath(rel) {
    const file = path.join(mediaDataDir, rel);
    if (!fs.existsSync(file)) throw new RequestError(404, 'video not found');
    const own = path.join(fs.realpathSync.native(mediaDataDir), rel);
    if (fs.realpathSync.native(file) !== own)
      throw new RequestError(400, 'url must be a library video');
    return file;
  }

  function remove(set) {
    set.controller.abort();
    sets = sets.filter((other) => other !== set);
  }

  // Deleting a video ends its Vault membership, so its set goes with it; and a
  // set that was ever made from a Vault video keeps needing the Vault, wherever
  // the video is now.
  function heldSets() {
    for (const set of sets) {
      const rel = vaultStore.relFromUrl(set.url);
      if (!fs.existsSync(path.join(mediaDataDir, rel))) remove(set);
      else set.vaulted ||= vaultStore.isVaulted(rel);
    }
    return sets;
  }

  const maySee = (req, set) => !set.vaulted || isVaultUnlocked(req);

  // The set that matches, if there is one and this request may see it.
  function heldSet(req, matches) {
    const set = heldSets().find(matches);
    if (set && !maySee(req, set)) throw new RequestError(403, 'Vault locked');
    return set || null;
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

  // Starts the next set in the queue, unless one is still being made. A
  // cancelled one counts until its picker has stopped, so that two never share
  // the sidecar.
  async function makeNext() {
    if (making) return;
    const set = heldSets().find(({ state }) => state === 'queued');
    if (!set) return;
    making = true;
    set.state = 'running';
    try {
      await run(set);
    } finally {
      making = false;
      void makeNext();
    }
  }

  async function run(set) {
    let outDir;
    try {
      // Checked again, since the file may have changed while the set waited.
      const file = realVideoPath(vaultStore.relFromUrl(set.url));
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-photo-set-'));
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
      if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  function setById(req) {
    const set = heldSet(req, ({ id }) => id === req.params.id);
    if (!set) throw new RequestError(404, 'not found');
    return set;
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
      const set = heldSet(req, (held) => held.url === url);
      res.json({ set: set && describe(set) });
    }),
  );

  // For pages that are not showing the videos: which ones have a set and how far
  // each is, without the photos. Locked Vault videos are not mentioned.
  router.get(
    '/photo-sets/current',
    handle((req, res) => {
      const visible = heldSets().filter((set) => maySee(req, set));
      res.json({
        sets: visible.map(({ id, url, state, done, total, error, photos }) => ({
          id,
          url,
          state,
          done,
          total,
          error,
          photoCount: photos.length,
        })),
      });
    }),
  );

  router.post(
    '/photo-sets',
    handle((req, res) => {
      const url = req.body?.url;
      const rel = videoFor(req, url);
      realVideoPath(rel);
      const existing = heldSet(req, (set) => set.url === url);
      if (existing?.state === 'queued' || existing?.state === 'running')
        return res.status(202).json({ set: describe(existing) });
      if (existing) remove(existing);
      if (sets.length >= MAX_SETS)
        throw new RequestError(
          409,
          `${MAX_SETS} photo sets are already waiting. Save or discard one first.`,
        );
      const set = {
        id: crypto.randomUUID(),
        url,
        vaulted: vaultStore.isVaulted(rel),
        state: 'queued',
        done: 0,
        total: 0,
        error: null,
        photos: [],
        controller: new AbortController(),
      };
      sets.push(set);
      void makeNext();
      res.status(202).json({ set: describe(set) });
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
      remove(set);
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
      remove(setById(req));
      res.json({ ok: true });
    }),
  );
}

module.exports = { registerPhotoSetRoutes };
