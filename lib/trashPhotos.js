'use strict';

// Saves a few photos from each trashed Vault video on its last day in the
// trash (RC-182). vaultStore.pruneDeleted() keeps a video until it is noted
// here as done, so whatever goes wrong only makes a video stay longer.
//
// The work runs in the queue of lib/photoSetRoutes.js, after everything else.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { hashImageFile } = require('./dedupScanner');
const logger = require('./logger');
const { getSharedMediaMeta } = require('./mediaMeta');
const { findMediaFiles } = require('./mediaScanner');
const { hashDistance } = require('./photoSetPicker');
const { recordingOf, recordingsWithPhotos } = require('./recordings');
const { storedHashes } = require('./similarShots');
const store = require('./sqliteStore');
const vaultStore = require('./vaultStore');

const NAMESPACE = 'vault-trash-photos';
const HOUR = 60 * 60;
const DAY = 24 * HOUR;
// Bits of the 64-bit image hash, of which similar shots allow 6 and the picker
// calls photos distinct from 10 on. A recompressed copy differs in 0 to 3; one
// made much smaller can differ in more. Missing a copy only costs a photo too
// many, but a wrong match loses one for good.
const MAX_COPY_DISTANCE = 3;
// The waits between them add up to most of a day. After that the video stays
// until someone looks at it.
const MAX_UNREADABLE_TRIES = 5;

// Error messages can hold a file name, so only their code is passed on.
const codeOf = (error) => error.code || error.name;
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const isNear = (a, b) => Boolean(a && b) && hashDistance(a, b) <= MAX_COPY_DISTANCE;
const isDone = ({ photos }) => Boolean(photos?.done);
const triesOf = ({ photos }) => photos?.tries || 0;

// Not while a failed try is recent: 1 hour, then 2, 4, 8 and so on up to a day.
function isDue({ photos }, now) {
  if (!photos) return true;
  if (photos.done || photos.unreadable >= MAX_UNREADABLE_TRIES) return false;
  const waited = now - photos.triedAt;
  // Negative after the clock was set back.
  return waited < 0 || waited >= Math.min(DAY, HOUR * 2 ** (photos.tries - 1));
}

function describeLate(late) {
  const unreadable = late.filter(({ photos }) => photos.unreadable).length;
  const one = late.length === 1;
  return [
    `${late.length} video${one ? ' is past its' : 's are past their'} keep time but ${one ? 'stays' : 'stay'} in the Vault trash, because ${one ? 'its' : 'their'} photos could not be saved.`,
    ...(unreadable
      ? [
          `${unreadable} cannot be read: restore ${unreadable === 1 ? 'it or delete it' : 'them or delete them'} on the Vault trash page.`,
        ]
      : []),
    ...(late.length > unreadable ? ['Rollcall tries again later.'] : []),
    "See Rollcall's log.",
  ].join(' ');
}

/**
 * Call tick() regularly; what it has to remember is in the database, so
 * restarts do not matter. The other functions are for the queue.
 *
 * @param {object} options
 * @param {number} options.count - photos per video at most.
 * @param {number} options.keepDays - for videos without a keep time of their own.
 * @param {string} options.mediaDir
 * @param {typeof import('./photoSetPicker').pickPhotos} options.pickPhotos
 * @param {((message: { title: string, body: string }) => Promise<boolean>) | null} options.alert
 * @param {() => boolean} [options.isBusy] - whether other work runs that someone waits for.
 * @param {() => number} [options.clock] - the time in Unix seconds.
 */
function createTrashPhotos({
  count,
  keepDays,
  mediaDir,
  pickPhotos,
  alert,
  isBusy = () => false,
  clock = () => Math.floor(Date.now() / 1000),
}) {
  let queue = null;
  // Set while a video is being looked at.
  let controller = null;
  // After a failure that the next video would run into too, until the next tick.
  let paused = false;

  // Hentai-Park sends photos of many of its recordings itself (RC-183). Notes
  // the videos of those as done, all at once, and returns the others.
  function leaveOutPhotographed(videos) {
    const hasName = ({ names }) => names.some(recordingOf);
    const photographed = videos.some(hasName) ? recordingsWithPhotos(mediaDir) : new Set();
    const isPhotographed = ({ names }) => names.some((name) => photographed.has(recordingOf(name)));
    const done = videos.filter(isPhotographed);
    if (!done.length) return videos;
    vaultStore.setTrashPhotos(done, { done: true });
    logger.info(
      `${done.length} trashed Vault video${done.length === 1 ? ' has' : 's have'} photos in the Vault already`,
    );
    return videos.filter((video) => !isPhotographed(video));
  }

  // Whether the photos of a video wait for someone to choose from them.
  const isInReview = ({ id }) => Boolean(queue?.inReview().includes(id));

  /** The next video to make photos from, or null. */
  function next() {
    if (paused || isBusy()) return null;
    try {
      const now = clock();
      const lastDay = vaultStore.trashedVideos(now - (keepDays - 1) * DAY, now + DAY);
      const due = leaveOutPhotographed(
        lastDay.filter((video) => !isDone(video) && !isInReview(video)),
      )
        .filter((video) => isDue(video, now))
        // One that keeps failing must not hold up the others.
        .sort((a, b) => triesOf(a) - triesOf(b) || a.deletedAt - b.deletedAt);
      return due[0] || null;
    } catch (error) {
      paused = true;
      logger.error(`Vault trash could not be read for photos: ${codeOf(error)}`);
      return null;
    }
  }

  // The images in the Library and the Vault. What is in the trash is not there.
  async function listImages(video, jobId) {
    const files = await findMediaFiles(mediaDir);
    const metadata = getSharedMediaMeta();
    const hashes = storedHashes(mediaDir);
    return files.flatMap(({ rel, type, size }) => {
      if (type !== 'image') return [];
      const provenance = metadata[rel]?.provenance;
      const isOwn = provenance?.importJobId === jobId;
      return {
        file: path.join(mediaDir, rel),
        size,
        hash: hashes[rel]?.hash,
        // Saved before a restart cut the work short.
        isOwn,
        isSameVideo:
          isOwn ||
          (provenance?.method === 'photo-set' && video.names.includes(provenance.originalName)),
      };
    });
  }

  // Reads only files that may well be a copy: of the same size, with a stored
  // hash that is near, or made from the same video.
  async function hasCopy(photo, images) {
    for (const { file, size, hash, isSameVideo } of images) {
      try {
        if (size === photo.image.length && sha256(fs.readFileSync(file)) === photo.sha256)
          return true;
        if (!isSameVideo && !isNear(hash, photo.hash)) continue;
        // The file may have changed since its hash was stored.
        if (isNear(await hashImageFile(file), photo.hash)) return true;
      } catch {
        // A file that cannot be read is no copy to rely on.
      }
    }
    return false;
  }

  async function leaveOutCopies(photos, video, jobId) {
    const images = await listImages(video, jobId);
    const room = count - images.filter(({ isOwn }) => isOwn).length;
    const kept = [];
    for (const { path: file, sec } of photos) {
      if (kept.length >= room) break;
      const image = fs.readFileSync(file);
      const photo = { sec, image, sha256: sha256(image), hash: await hashImageFile(file) };
      const isRepeat = kept.some(
        (other) => other.sha256 === photo.sha256 || isNear(other.hash, photo.hash),
      );
      if (!isRepeat && !(await hasCopy(photo, images))) kept.push(photo);
    }
    return kept;
  }

  async function savePhotosOf(video, signal, enter) {
    const jobId = `${video.id}-${video.deletedAt}`;
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-trash-photos-'));
    try {
      const { photos } = await pickPhotos(video.file, outDir, {
        count,
        signal,
        onProgress: () => {
          if (!vaultStore.isStillTrashed(video)) controller.abort();
        },
      });
      enter('comparing');
      const kept = await leaveOutCopies(photos.slice(0, count), video, jobId);
      enter('saving');
      // From here on nothing else runs in between. An interrupted video starts
      // over later, unless someone chooses its photos by then.
      if (signal.aborted || !vaultStore.isStillTrashed(video)) return;
      const saved = queue.savePhotos({ id: jobId }, kept, {
        rel: video.names[0],
        vaulted: true,
        reviewed: false,
        createdAt: clock(),
        meta: video.source,
      });
      if (saved.length) queue.enqueueScan(saved);
      vaultStore.setTrashPhotos(video, { done: true });
      logger.info(
        `Saved ${saved.length} photo${saved.length === 1 ? '' : 's'} from a trashed Vault video`,
      );
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  function noteFailure(video, error, stage) {
    // Before anything else, so that a database that fails too does not make the
    // queue try the same video over and over.
    paused = !error.unreadable;
    logger.warn(
      `Photos of a trashed Vault video could not be saved, so it stays (${stage}, ${error.unreadable ? 'unreadable video' : codeOf(error)})`,
    );
    vaultStore.setTrashPhotos(video, {
      triedAt: clock(),
      tries: triesOf(video) + 1,
      unreadable: (video.photos?.unreadable || 0) + (error.unreadable ? 1 : 0),
    });
  }

  /** Deals with a video from next(). Never throws. */
  async function run(video) {
    controller = new AbortController();
    const { signal } = controller;
    let stage = 'picking';
    try {
      await savePhotosOf(video, signal, (name) => (stage = name));
    } catch (error) {
      try {
        // Not a failure when it was interrupted, restored or deleted.
        if (!signal.aborted && vaultStore.isStillTrashed(video)) noteFailure(video, error, stage);
      } catch (storageError) {
        paused = true;
        logger.error(`Vault trash photos could not be recorded: ${codeOf(storageError)}`);
      }
    } finally {
      controller = null;
    }
  }

  // Alerts once per kind of problem, until no video has it any more. An
  // undelivered alert is not remembered, so the next tick sends it again.
  async function report() {
    const now = clock();
    const late = vaultStore
      .trashedVideos(now - keepDays * DAY, now)
      .filter((video) => video.photos && !isDone(video) && !isInReview(video));
    const kinds = [...new Set(late.map(({ photos }) => (photos.unreadable ? 'video' : 'other')))];
    const alerted = store.get(NAMESPACE, 'alerted') || [];
    const isNew = kinds.some((kind) => !alerted.includes(kind));
    if (!isNew && kinds.length === alerted.length) return;
    const title = 'Rollcall: photos of trashed videos not saved';
    if (isNew && !(await alert?.({ title, body: describeLate(late) }))) return;
    if (kinds.length) store.set(NAMESPACE, kinds, 'alerted');
    else store.remove(NAMESPACE, 'alerted');
  }

  return {
    /** Gives this the queue to work in: { start, savePhotos, enqueueScan, waiting, inReview }. */
    attach(photoQueue) {
      queue = photoQueue;
    },
    /**
     * What the queue has for people: whether a set or an import is to be made,
     * and the URLs of videos with photos that wait to be saved.
     */
    waiting: () => queue?.waiting() ?? { isBusy: true, unsaved: [] },
    next,
    run,
    /** Stops the running video for work that someone waits for. It starts over later. */
    interrupt() {
      controller?.abort();
    },
    async tick() {
      paused = false;
      queue?.start();
      try {
        await report();
      } catch (error) {
        logger.warn(`Vault trash photos alert could not be recorded: ${codeOf(error)}`);
      }
    },
  };
}

module.exports = { createTrashPhotos };
