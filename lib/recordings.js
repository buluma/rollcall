'use strict';

// The full recordings that Hentai-Park (hp) sends to the Vault: which videos
// those are, which of them must stay, and which have photos in the Vault.
// Shared by the cleanup (lib/recordingCleanup.js), its dry run
// (scripts/recording-cleanup-report.js) and lib/trashPhotos.js.

const fs = require('fs');
const path = require('path');
const mediaMeta = require('./mediaMeta');
const { MEDIA_EXTS } = require('./mediaScanner');
const vaultStore = require('./vaultStore');

const DAY = 24 * 60 * 60;
// How long a restored video is left alone. Everything around it is replaced
// within days, so someone has time to look at it and make it a favourite, but a
// forgotten one does not take up space forever.
const RESTORED_DAYS = 30;

// What hp calls its uploads: hp-<label>-<recording>-<part>-<id>.<ext>, and the
// video it sends for photos only: hp-<label>-<recording>.mp4. The recording is
// 10 hex digits. A name that differs in any way is not taken for one.
const VIDEO_NAME = /^hp-[\w.-]+-([0-9a-f]{10})-\d{4}-\d+(\.[a-z0-9]+)$/;
const PHOTO_SET_NAME = /^hp-[\w.-]+-([0-9a-f]{10})\.mp4$/;

/** The recording that a file with this original name is a part of, or null. */
function recordingOf(name) {
  const [, recording, ext] = VIDEO_NAME.exec(name) || [];
  return MEDIA_EXTS.get(ext) === 'video' ? recording : null;
}

/** The recordings of which hp sent photos that are still in the Vault. */
function recordingsWithPhotos(mediaDir) {
  const metadata = mediaMeta.getSharedMediaMeta();
  const found = new Set();
  for (const { storageName } of vaultStore.list()) {
    const { method, originalName } = metadata[storageName]?.provenance || {};
    const recording = method === 'photo-set' && PHOTO_SET_NAME.exec(originalName)?.[1];
    if (recording && !found.has(recording) && fs.existsSync(path.join(mediaDir, storageName)))
      found.add(recording);
  }
  return found;
}

/**
 * Notes that Hentai-Park sent all of these recordings to Telegram itself, so
 * that lib/recordingCopies.js sends no second copy. Takes the 10 hex digits from
 * their file names. Those the Vault does not have are ignored.
 */
function noteTelegramCopies(uploads) {
  const sent = new Set(uploads);
  const files = [...vaultStore.list(), ...vaultStore.list({ deleted: true })];
  vaultStore.setCopied(
    files
      .filter(({ type, originalName }) => type === 'video' && sent.has(recordingOf(originalName)))
      .map(({ id }) => id),
  );
}

// With a time that makes no sense it cannot be told which video is the oldest,
// and the trash cleanup would never delete the file.
const isUsable = (time, now) => Number.isInteger(time) && time > 0 && time <= now;

function reasonToStay({ storageName, uploadedAt, restoredAt }, { favorites, unsaved, now }) {
  if (favorites.has(storageName)) return 'favorite';
  // Also when the clock was set back since.
  if (restoredAt && now - restoredAt < RESTORED_DAYS * DAY) return 'restored';
  if (unsaved.has(storageName)) return 'unsaved';
  return isUsable(uploadedAt, now) ? null : 'unclear';
}

/**
 * The recordings in the Vault, oldest first by when they were added to it.
 * `keep` says why one must stay, or is null. Recordings whose file is gone are
 * left out, as they take up no space.
 *
 * @param {object} options
 * @param {string} options.mediaDir
 * @param {string[]} options.favorites - URLs of the favourites.
 * @param {string[]} options.unsaved - URLs of videos with photos that wait to be saved.
 * @param {number} options.now - Unix seconds.
 */
function listRecordings({ mediaDir, favorites, unsaved, now }) {
  const rels = (urls) => new Set(urls.map(vaultStore.relFromUrl));
  const context = { favorites: rels(favorites), unsaved: rels(unsaved), now };
  const byRel = new Map();
  for (const item of vaultStore.list()) {
    const { storageName, originalName, type, uploadedAt } = item;
    const recording = type === 'video' ? recordingOf(originalName) : null;
    if (!recording) continue;
    const file = fs.lstatSync(path.join(mediaDir, storageName), { throwIfNoEntry: false });
    if (!file?.isFile()) continue;
    byRel.set(storageName, {
      url: vaultStore.urlFromRel(storageName),
      recording,
      size: file.size,
      addedAt: isUsable(uploadedAt, now) ? uploadedAt : 0,
      keep: reasonToStay(item, context),
    });
  }
  return [...byRel.values()].sort((a, b) => a.addedAt - b.addedAt || (a.url < b.url ? -1 : 1));
}

module.exports = {
  RESTORED_DAYS,
  recordingOf,
  recordingsWithPhotos,
  noteTelegramCopies,
  listRecordings,
};
