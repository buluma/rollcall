'use strict';

// Photo sets, mounted by createFaceRoutes under /photo-sets: the photos
// lib/photoSetPicker.js finds in one library video, or in one in the Vault
// trash, held for approval and saved as ordinary library files. Sets are made
// one at a time and wait in a queue for their turn. They exist in memory only,
// so nothing of an unapproved set (or of a Vault video) is left on disk.
//
// An uploading app (Hentai-Park) can also send a video it does not want kept:
// /photo-sets/import saves the photos straight to the Vault and drops the video.
// Imports share the queue but wait for sets, which someone is watching.
// Photos that are saved from trashed Vault videos without review
// (lib/trashPhotos.js) use it only while it is empty.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const formidable = require('formidable');
const sharp = require('sharp');
const logger = require('./logger');
const mediaMeta = require('./mediaMeta');
const vaultStore = require('./vaultStore');

const PREVIEW_WIDTH = 480;
// Keeps saved names well under the 255-byte limit, whatever the script.
const MAX_STEM_LENGTH = 40;
// Finished sets keep up to 20 full-size photos each in memory.
const MAX_SETS = 10;
const IMPORT_DIR_PREFIX = '.rollcall-photo-import-';
const MAX_IMPORT_BYTES = 1024 * 1024 * 1024;
const MAX_IMPORT_PHOTOS = 20;
// Each unfinished import holds a video of up to 1 GiB on disk.
const MAX_UNFINISHED_IMPORTS = 3;
// Results stay readable until this many newer imports have finished.
const MAX_FINISHED_IMPORTS = 100;
// How a set names a video in the Vault trash, which has no /media-files URL.
const TRASH_URL = /^\/api\/media\/vault\/trash\/([^/]+)$/;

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
 * @param {typeof deps.pickPhotos} [deps.pickImportPhotos] - the same for imports and exports.
 * @param {(req: object) => boolean} deps.isVaultUnlocked
 * @param {(files: object[]) => void} deps.enqueueScan - queues saved photos for face indexing.
 * @param {(file: string, ext: string, type: string) => Promise<void>} deps.validateUploadedMedia
 * @param {(fields: object) => { handle: string | null, sourceUrl: string | null }} deps.uploadSource
 * @param {ReturnType<typeof import('./trashPhotos').createTrashPhotos>} [deps.trashPhotos]
 */
function registerPhotoSetRoutes(
  router,
  {
    mediaDataDir,
    mediaExts,
    pickPhotos,
    pickImportPhotos = pickPhotos,
    isVaultUnlocked,
    enqueueScan,
    validateUploadedMedia,
    uploadSource,
    trashPhotos,
  },
) {
  // Oldest first, at most one per video; a set leaves when it is saved or discarded.
  let sets = [];
  // Oldest first, finished ones included.
  let imports = [];
  let making = false;

  // Videos of imports that a restart cut short; their senders send them again.
  if (fs.existsSync(mediaDataDir))
    for (const name of fs.readdirSync(mediaDataDir))
      if (name.startsWith(IMPORT_DIR_PREFIX))
        fs.rmSync(path.join(mediaDataDir, name), { recursive: true, force: true });

  const handle = (fn) => (req, res) => {
    try {
      fn(req, res);
    } catch (err) {
      if (!(err instanceof RequestError)) logger.error(`[photoSets] ${err.message}`);
      res.status(err.status || 500).json({ error: err.message });
    }
  };

  /** The video a set is asked for: `trashed` when it is in the Vault trash, or else its `rel`. */
  function videoFor(req, url) {
    const [, trashId] = (typeof url === 'string' && TRASH_URL.exec(url)) || [];
    if (trashId) {
      if (!isVaultUnlocked(req)) throw new RequestError(403, 'Vault locked');
      const trashed = vaultStore.trashedVideo(trashId);
      if (!trashed) throw new RequestError(404, 'This video is no longer in the trash');
      return { trashed };
    }
    const rel = vaultStore.relFromUrl(url);
    if (!rel || mediaExts.get(path.extname(rel).toLowerCase()) !== 'video')
      throw new RequestError(400, 'url must be a library video');
    if (vaultStore.isVaulted(rel) && !isVaultUnlocked(req))
      throw new RequestError(403, 'Vault locked');
    return { rel };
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
  // the video is now. A set of a video in the trash goes when that is restored or
  // deleted for good.
  function heldSets() {
    for (const set of sets) {
      if (set.trashed) {
        if (!vaultStore.isStillTrashed(set.trashed)) remove(set);
        continue;
      }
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

  // Starts the next set in the queue, or else the next import, unless one is
  // still being made. A cancelled one counts until its picker has stopped, so
  // that two never share the sidecar. Nobody waits for the photos of
  // lib/trashPhotos.js, so those make way and start over later.
  async function makeNext() {
    const isQueued = ({ state }) => state === 'queued';
    const set = heldSets().find(isQueued);
    const next = set || imports.find(isQueued);
    if (making) {
      if (next) trashPhotos?.interrupt();
      return;
    }
    const video = next ? null : trashPhotos?.next();
    if (!next && !video) return;
    making = true;
    if (next) next.state = 'running';
    try {
      await (video ? trashPhotos.run(video) : set ? run(set) : runImport(next));
    } finally {
      making = false;
      void makeNext();
    }
  }

  // The ids of videos in the trash whose photos wait for someone's choice, which
  // keeps the cleanup from deleting them.
  const inReview = () =>
    sets
      .filter(({ trashed, state, photos }) => trashed && state === 'ready' && photos.length)
      .map(({ trashed }) => trashed.id);

  async function run(set) {
    let outDir;
    try {
      // Checked again, since the file may have changed while the set waited.
      const file = set.trashed?.file ?? realVideoPath(vaultStore.relFromUrl(set.url));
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

  async function runImport(job) {
    const outDir = path.join(job.dir, 'photos');
    try {
      fs.mkdirSync(outDir);
      const { photos } = await pickImportPhotos(job.file, outDir, {
        count: job.count,
        onProgress: ({ done, total }) => Object.assign(job, { done, total }),
      });
      // Keep only bounded, short-lived previews in memory. The full video is
      // discarded in finally, including on a failed decode or Vault write.
      const selected = job.exporting ? photos.slice(0, job.count) : photos;
      const images = [];
      if (job.exporting) {
        for (const photo of selected) {
          const jpeg = await sharp(photo.path)
            .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 85 })
            .toBuffer();
          images.push(jpeg.toString('base64'));
        }
      }
      const source = {
        rel: job.originalName,
        vaulted: true,
        reviewed: false,
        createdAt: Math.floor(Date.now() / 1000),
        meta: {
          ...(job.source.handle ? { authorHandle: job.source.handle } : {}),
          provenance: { sourceUrl: job.source.sourceUrl, sourceAccount: job.source.handle },
        },
      };
      const arrived = (job.save ? selected : []).map((photo) => {
        const image = fs.readFileSync(photo.path);
        return { sec: photo.sec, image, sha256: sha256(image) };
      });
      // The same video can arrive again when its sender missed the answer.
      const known = vaultStore.activeHashes();
      const isNew = ({ sha256: hash }) => !known.has(hash) && known.add(hash);
      const fresh = arrived.filter(isNew);
      const saved = savePhotos(job, fresh, source);
      const duplicates = arrived.length - fresh.length;
      Object.assign(job, { state: 'done', saved: saved.length, duplicates });
      if (saved.length) enqueueScan(saved);
      if (job.exporting) {
        job.images = images;
        setTimeout(() => {
          delete job.images;
        }, 120_000).unref();
        const previews = imports.filter((item) => item.images);
        for (const older of previews.slice(0, -4)) delete older.images;
      }
    } catch (err) {
      logger.warn(`[photoSets] could not import photos: ${err.message}`);
      Object.assign(job, { state: 'failed', error: err.message });
    } finally {
      fs.rmSync(job.dir, { recursive: true, force: true });
      const finished = imports.filter(({ state }) => state === 'done' || state === 'failed');
      const expired = new Set(finished.slice(0, -MAX_FINISHED_IMPORTS));
      imports = imports.filter((other) => !expired.has(other));
    }
  }

  function describeImport({ id, state, done, total, saved, duplicates, error, images }) {
    return { id, state, done, total, saved, duplicates, error, images };
  }

  const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

  function setById(req) {
    const set = heldSet(req, ({ id }) => id === req.params.id);
    if (!set) throw new RequestError(404, 'not found');
    return set;
  }

  /**
   * Saves all of these photos or, when one fails, none. Vault membership and
   * metadata come first and the finished files are renamed into place last: a
   * scan can run at any moment, and must never see a photo from a Vault video as
   * ordinary Library media. Each of the two is one write for all photos, because
   * it rewrites everything there is and holds up every request (RC-206).
   */
  function savePhotos(set, photos, { rel, vaulted, reviewed, meta, createdAt }) {
    if (!photos.length) return [];
    const stem = Array.from(path.basename(rel, path.extname(rel)))
      .slice(0, MAX_STEM_LENGTH)
      .join('')
      .replace(/[^\p{L}\p{N}._-]+/gu, '_')
      .replace(/^\.+/, '_');
    const files = photos.map(({ sec, image, sha256: hash }) => {
      const name = `${stem}-${sec.toFixed(2)}s-${crypto.randomUUID()}.jpg`;
      const storageName = path.posix.join(path.posix.dirname(rel), name);
      const destination = path.join(mediaDataDir, storageName);
      return {
        image,
        destination,
        partial: `${destination}.partial`,
        record: {
          storageName,
          originalName: name,
          type: 'image',
          size: image.length,
          sha256: hash ?? sha256(image),
        },
      };
    });
    const rels = files.map(({ record }) => record.storageName);
    const now = Math.floor(Date.now() / 1000);
    try {
      // Flushed, as the video may be deleted next and a power cut must not lose both.
      for (const { partial, image } of files) fs.writeFileSync(partial, image, { flush: true });
      const ids = vaultStore.addFiles(
        files.map(({ record }) => record),
        { vaulted, sourceHandle: meta?.authorHandle },
      );
      // Not copied from the video: its post id and source URL (deleting a photo
      // would block the post from downloads) and its avatar file (deleting a
      // photo would delete it).
      mediaMeta.recordImports(
        rels,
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
          ...(reviewed ? { inboxReviewedAt: now } : {}),
          ...(meta?.author ? { author: meta.author } : {}),
          ...(meta?.authorHandle ? { authorHandle: meta.authorHandle } : {}),
        },
      );
      for (const { partial, destination } of files) fs.renameSync(partial, destination);
      return rels.map((photoRel, index) => ({
        url: vaultStore.urlFromRel(photoRel),
        type: 'image',
        ...(ids[index] ? { vaultId: ids[index] } : {}),
        ...(meta?.authorHandle ? { sourceHandle: meta.authorHandle } : {}),
      }));
    } catch (err) {
      for (const { partial, destination, record } of files) {
        fs.rmSync(partial, { force: true });
        fs.rmSync(destination, { force: true });
        mediaMeta.deleteMediaMeta(record.storageName);
        const item = vaultStore.findByRel(record.storageName);
        if (item) vaultStore.removeItem(item.id);
      }
      throw err;
    }
  }

  // What the photos of an approved set take over from their video.
  function sourceFor({ url, trashed }) {
    // Approving the photos was their review.
    const reviewed = true;
    // Undefined for a file that is gone; the photos can still be saved.
    const fileTime = (file) => {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      return stat && Math.floor(stat.mtimeMs / 1000);
    };
    if (trashed)
      return {
        rel: trashed.names[0],
        meta: trashed.source,
        vaulted: true,
        reviewed,
        createdAt: trashed.source?.createdAt || fileTime(trashed.file) || trashed.deletedAt,
      };
    const rel = vaultStore.relFromUrl(url);
    const file = realVideoPath(rel);
    const meta = mediaMeta.getMediaMeta(rel);
    return {
      rel,
      meta,
      vaulted: vaultStore.isVaulted(rel),
      reviewed,
      createdAt: meta?.createdAt || fileTime(file),
    };
  }

  // The choice was made, so lib/trashPhotos.js must not add the other photos.
  // The chosen ones are saved by now, so a failure must not look like theirs.
  function noteChosen(trashed) {
    try {
      vaultStore.setTrashPhotos(trashed, { done: true });
    } catch (err) {
      logger.error(
        `[photoSets] photos of a trashed video were saved but not noted: ${err.code || err.name}`,
      );
    }
  }

  function waiting() {
    const isUnfinished = ({ state }) => state === 'queued' || state === 'running';
    const held = heldSets();
    return {
      isBusy: held.some(isUnfinished) || imports.some(isUnfinished),
      unsaved: held
        .filter(({ state, trashed }) => state === 'ready' && !trashed)
        .map(({ url }) => url),
    };
  }

  trashPhotos?.attach({
    start: () => void makeNext(),
    savePhotos,
    enqueueScan,
    waiting,
    inReview,
  });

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
        sets: visible.map(({ id, url, trashed, state, done, total, error, photos }) => ({
          id,
          url,
          // The URL of a video in the trash does not say what it is called.
          ...(trashed && { name: trashed.names[1] || trashed.names[0] }),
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
      const { rel, trashed } = videoFor(req, url);
      if (!trashed) realVideoPath(rel);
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
        trashed,
        vaulted: Boolean(trashed) || vaultStore.isVaulted(rel),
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

  // Answers once the video has arrived; the sender then polls the import, which
  // can take minutes. Like /upload it only adds to the Vault, so it works while
  // the Vault is locked, and it never answers with the photos.
  // Export does answer with them, for the sender to use, and saves them to the
  // Vault only when asked to.
  router.post('/photo-sets/import', (req, res) => receiveVideo(req, res, false));
  router.post('/photo-sets/export', (req, res) => receiveVideo(req, res, true));
  function receiveVideo(req, res, exporting) {
    const dir = fs.mkdtempSync(path.join(mediaDataDir, IMPORT_DIR_PREFIX));
    const refuse = (status, message) => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!res.headersSent) res.status(status).json({ error: message });
    };
    const form = formidable.formidable({
      multiples: true,
      uploadDir: dir,
      keepExtensions: true,
      allowEmptyFiles: false,
      maxFiles: 1,
      maxFileSize: MAX_IMPORT_BYTES,
      filter: ({ name }) => name === 'files',
    });
    form.parse(req, (error, fields, parsed) => {
      if (error)
        return refuse(error.code === 1009 || error.code === 1016 ? 413 : 400, error.message);
      void (async () => {
        const files = [parsed?.files ?? []].flat();
        if (files.length !== 1) throw new RequestError(400, 'exactly one video is required');
        const originalName = path.basename(files[0].originalFilename || 'video');
        const ext = path.extname(originalName).toLowerCase();
        if (mediaExts.get(ext) !== 'video') throw new RequestError(400, 'files must be a video');
        const counts = [fields?.count ?? []].flat();
        const count = Number(counts[0]);
        if (
          counts.length !== 1 ||
          !/^\d+$/.test(counts[0]) ||
          count < 1 ||
          count > MAX_IMPORT_PHOTOS
        )
          throw new RequestError(400, `count must be from 1 to ${MAX_IMPORT_PHOTOS}`);
        const save = [fields?.save ?? []].flat();
        if (exporting && (count > 9 || save.length !== 1 || !['yes', 'no'].includes(save[0])))
          throw new RequestError(400, 'export requires save=yes or no and at most 9 photos');
        let source;
        try {
          source = uploadSource(fields);
          await validateUploadedMedia(files[0].filepath, ext, 'video');
        } catch (err) {
          throw new RequestError(400, err.message);
        }
        const unfinished = imports.filter(({ state }) => state === 'queued' || state === 'running');
        if (unfinished.length >= MAX_UNFINISHED_IMPORTS)
          throw new RequestError(503, 'Too many videos are waiting. Try again later.');
        const job = {
          id: crypto.randomUUID(),
          exporting,
          save: !exporting || save[0] === 'yes',
          dir,
          file: files[0].filepath,
          originalName,
          source,
          count,
          state: 'queued',
          done: 0,
          total: 0,
          saved: 0,
          duplicates: 0,
          error: null,
        };
        imports.push(job);
        void makeNext();
        res.status(202).json({ import: describeImport(job) });
      })().catch((err) => refuse(err.status || 500, err.message));
    });
  }

  // Registered one by one: the live server's router takes no list of paths.
  const answerJob = (exporting) =>
    handle((req, res) => {
      const job = imports.find(({ id }) => id === req.params.id);
      if (!job || job.exporting !== exporting) throw new RequestError(404, 'not found');
      res.set('Cache-Control', 'no-store');
      res.json({ import: describeImport(job) });
    });
  router.get('/photo-sets/import/:id', answerJob(false));
  router.get('/photo-sets/export/:id', answerJob(true));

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

      const saved = savePhotos(
        set,
        chosen.map((index) => set.photos[index]),
        sourceFor(set),
      );
      remove(set);
      enqueueScan(saved);
      if (set.trashed) noteChosen(set.trashed);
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
