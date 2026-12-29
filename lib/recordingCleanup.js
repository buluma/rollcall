'use strict';

// Moves the oldest Hentai-Park recordings to the Vault trash when they take up
// too much of the Vault (RC-183). From there lib/trashPhotos.js saves photos of
// them and lib/vaultTrashCleanup.js deletes them for good after a day. They are
// in no backup, so whatever is unclear keeps a video.

const { createAlertOnce } = require('./alertOnce');
const logger = require('./logger');
const { RESTORED_DAYS, listRecordings } = require('./recordings');
const store = require('./sqliteStore');
const vaultStore = require('./vaultStore');

const NAMESPACE = 'recording-cleanup';
// As the app shows file sizes.
const GB = 1024 ** 3;
const TRASH_RULE = { reason: 'recordings', keepDays: 1 };
// Moving files holds up every other request, so few go at a time.
const BATCH = 5;
const PAUSE_MS = 2000;
const TITLE = 'Rollcall: Vault recordings not cleaned up';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plural = (count) => `${count} recording${count === 1 ? '' : 's'}`;
const gigabytes = (bytes) => `${(bytes / GB).toFixed(1)} GB`;
const totalSize = (videos) => videos.reduce((sum, { size }) => sum + size, 0);
// Error messages can hold a file name, so only their code is passed on.
const codeOf = (error) => error.code || error.name;

/** The marks in bytes for two settings in GB, or null after saying what is wrong with them. */
function readMarks(start, stop, warn) {
  const [startBytes, stopBytes] = [start, stop].map((value) => Number(value || NaN) * GB);
  if (![startBytes, stopBytes].every((bytes) => Number.isFinite(bytes) && bytes > 0))
    warn('the start and the stop mark must both be a number of GB above 0');
  else if (stopBytes >= startBytes) warn('the stop mark must be below the start mark');
  else return { startBytes, stopBytes };
  return null;
}

/**
 * The marks to clean up by, or null when that is off. Logs why when it is off
 * although someone wanted it.
 */
function cleanupMarks({ start, stop, hasTrashCleanup, hasTrashPhotos, logger: log = logger }) {
  if (!start && !stop) return null;
  const warn = (reason) =>
    log.warn(
      `Old recordings are not cleaned up (ROLLCALL_VAULT_RECORDINGS_START_GB, ROLLCALL_VAULT_RECORDINGS_STOP_GB): ${reason}.`,
    );
  const marks = readMarks(start, stop, warn);
  if (!marks) return null;
  if (hasTrashCleanup && hasTrashPhotos) return marks;
  warn(
    hasTrashCleanup
      ? 'ROLLCALL_VAULT_TRASH_PHOTOS must be on, or they would be deleted without saving photos'
      : 'ROLLCALL_VAULT_TRASH_CLEANUP must be on, or they would only fill the trash',
  );
  return null;
}

/**
 * What is to be done right now, without doing it. A cleanup begins above the
 * start mark and then goes on to the stop mark, also after a restart; with
 * other marks than it began with, it has to begin anew. `skip` holds URLs of
 * videos to pass over; for the other options see listRecordings().
 *
 * @returns {{ recordings: object[], size: number, isNeeded: boolean, remove: object[] }}
 */
function planCleanup({ marks, skip = new Map(), ...options }) {
  const recordings = listRecordings(options);
  const size = totalSize(recordings);
  const begun = store.get(NAMESPACE, 'run');
  const goesOn = begun?.startBytes === marks.startBytes && begun.stopBytes === marks.stopBytes;
  const isNeeded = size > (goesOn ? marks.stopBytes : marks.startBytes);
  const remove = [];
  let left = size;
  for (const recording of isNeeded ? recordings : []) {
    if (left <= marks.stopBytes) break;
    if (recording.keep || skip.has(recording.url)) continue;
    remove.push(recording);
    left -= recording.size;
  }
  // Then there are no favourites either, and what they were is not known.
  if (remove.length && !store.readFaceIndex([]))
    throw Object.assign(new Error('There is no face index, so favourites are not known'), {
      code: 'NO_FACE_INDEX',
    });
  return { recordings, size, isNeeded, remove };
}

function describeKept(recordings, size, marks) {
  const kinds = [
    ['favorite', (count) => `${count} favourite${count === 1 ? '' : 's'}`],
    ['restored', (count) => `${count} restored in the last ${RESTORED_DAYS} days`],
    ['unsaved', (count) => `${count} with photos that wait to be saved`],
    ['unclear', (count) => `${count} without a usable date`],
  ].flatMap(([reason, describe]) => {
    const count = recordings.filter(({ keep }) => keep === reason).length;
    return count ? [describe(count)] : [];
  });
  return `Recordings take ${gigabytes(size)} of the Vault, more than the stop mark of ${gigabytes(marks.stopBytes)}, but none of the ${recordings.length} left may be removed (${kinds.join(', ')}). New ones are removed soon after they arrive.`;
}

/**
 * Call tick() regularly; what it has to remember is in the database, so
 * restarts do not matter.
 *
 * @param {object} options
 * @param {{ startBytes: number, stopBytes: number }} options.marks
 * @param {string} options.mediaDir
 * @param {ReturnType<typeof import('./mediaDeletion').createMediaDeletion>} options.deletion
 * @param {() => string[]} options.getFavorites
 * @param {ReturnType<typeof import('./trashPhotos').createTrashPhotos>} options.photos
 * @param {() => boolean} options.isBusy - whether a scan, face grouping, import or photo set runs.
 * @param {((message: { title: string, body: string }) => Promise<boolean>) | null} options.alert
 * @param {() => Promise<void>} [options.pause] - between two batches.
 * @param {() => number} [options.clock] - the time in Unix seconds.
 */
function createRecordingCleanup({
  marks,
  mediaDir,
  deletion,
  getFavorites,
  photos,
  isBusy,
  alert,
  pause = () => sleep(PAUSE_MS),
  clock = () => Math.floor(Date.now() / 1000),
}) {
  const reportFailure = createAlertOnce(NAMESPACE, alert);
  const reportKept = createAlertOnce(`${NAMESPACE}-kept`, alert);
  let running = false;

  const tooManyKept = (recordings, size) => ({
    key: 'kept',
    title: 'Rollcall: Vault recordings still take too much space',
    body: describeKept(recordings, size, marks),
  });

  // Moves videos to the trash. Returns those that could not be, with the reason.
  function move(videos) {
    const urls = videos.map(({ url }) => url);
    let prepared;
    try {
      prepared = deletion.prepareVaultDeletes(urls);
      // Deleting a file that is not in the Vault would be for good.
      if (prepared.length !== urls.length) {
        deletion.settleVaultDeletes(prepared);
        throw Object.assign(new Error('not in the Vault'), { code: 'NOT_IN_VAULT' });
      }
    } catch (error) {
      // One that is in the way must not keep the others.
      if (videos.length > 1) return videos.flatMap((video) => move([video]));
      return [{ url: urls[0], code: codeOf(error) }];
    }
    for (const file of prepared) file.trashRule = TRASH_RULE;
    const { ok, results } = deletion.deleteFiles(urls, prepared);
    if (!ok) return urls.map((url) => ({ url, code: 'NOT_DELETED' }));
    return results.filter((result) => !result.ok).map(({ url }) => ({ url, code: 'NOT_DELETED' }));
  }

  function failure(failed) {
    if (!failed.size) return null;
    const codes = [...new Set(failed.values())].sort().join(', ');
    logger.error(`${plural(failed.size)} could not be moved to the Vault trash (${codes})`);
    const one = failed.size === 1;
    return {
      key: `files: ${codes}`,
      title: TITLE,
      body: `${plural(failed.size)} could not be moved to the Vault trash. ${one ? 'It stays' : 'They stay'} in the Vault and Rollcall tries again. See Rollcall's log.`,
    };
  }

  // Returns two problems: videos that could not be moved, and too many that must
  // stay. Each is null when there is none, or undefined when that is not known.
  async function clean(moved) {
    const failed = new Map();
    for (let isFirst = true; ; isFirst = false) {
      const waiting = photos.waiting();
      if (isBusy() || waiting.isBusy) return { failure: failure(failed) ?? undefined };
      if (isFirst) vaultStore.undoCutOffDeletes(mediaDir);

      // Chosen anew for every batch, and nothing else runs before it is moved:
      // a video may just have become a favourite.
      const { recordings, size, isNeeded, remove } = planCleanup({
        marks,
        mediaDir,
        favorites: getFavorites(),
        unsaved: waiting.unsaved,
        now: clock(),
        skip: failed,
      });
      moved.left = size;
      const batch = remove.slice(0, BATCH);
      if (!batch.length) {
        if (store.get(NAMESPACE, 'run')) store.remove(NAMESPACE, 'run');
        if (failed.size) return { failure: failure(failed) };
        if (isNeeded) return { failure: null, kept: tooManyKept(recordings, size) };
        // Not solved as long as those alone are too much.
        const isSolved = totalSize(recordings.filter(({ keep }) => keep)) <= marks.stopBytes;
        return { failure: null, kept: isSolved ? null : undefined };
      }

      if (isFirst) store.set(NAMESPACE, marks, 'run');
      for (const { url, code } of move(batch)) failed.set(url, code);
      const done = batch.filter(({ url }) => !failed.has(url));
      moved.count += done.length;
      moved.size += totalSize(done);
      moved.left -= totalSize(done);
      // The next ones would most likely fail as well.
      if (!done.length) return { failure: failure(failed) };
      await pause();
    }
  }

  async function run() {
    const moved = { count: 0, size: 0, left: 0 };
    try {
      return await clean(moved);
    } catch (error) {
      logger.error(`Cleanup of old recordings failed: ${codeOf(error)}`);
      return {
        failure: {
          key: `run: ${codeOf(error)}`,
          title: TITLE,
          body: "The cleanup of old recordings stopped with an error. Rollcall tries again. See Rollcall's log.",
        },
      };
    } finally {
      if (moved.count) {
        logger.info(
          `Moved ${plural(moved.count)} (${gigabytes(moved.size)}) to the Vault trash; ${gigabytes(moved.left)} of recordings are left in the Vault`,
        );
        // Their last day in the trash has begun.
        await photos.tick();
      }
    }
  }

  return {
    async tick() {
      if (running) return;
      running = true;
      try {
        const { failure: problem, kept } = await run();
        if (problem !== undefined) await reportFailure(problem);
        if (kept !== undefined) await reportKept(kept);
      } catch (error) {
        logger.warn(`Alert about old recordings could not be recorded: ${codeOf(error)}`);
      } finally {
        running = false;
      }
    },
  };
}

module.exports = { GB, cleanupMarks, planCleanup, createRecordingCleanup };
