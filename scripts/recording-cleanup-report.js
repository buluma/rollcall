#!/usr/bin/env bun
'use strict';

// What the cleanup of old Hentai-Park recordings (RC-183) would move to the
// Vault trash right now. Changes nothing and prints totals only, never a name.
// Run it from the same environment as Rollcall, before switching that on:
//   bun scripts/recording-cleanup-report.js --start-gb 100 --stop-gb 90
// Without the options it uses ROLLCALL_VAULT_RECORDINGS_START_GB and _STOP_GB.
// With --hours, or ROLLCALL_VAULT_RECORDINGS_HOURS, it also says what going by
// age would do.
// Videos with photos that wait to be saved are not known here; Rollcall leaves
// those alone for that long.

const { parseArgs } = require('util');

const { getFavorites } = require('../lib/faceIndexer');
const { MEDIA_EXTS } = require('../lib/mediaScanner');
const { GB, cleanupAge, cleanupMarks, planCleanup } = require('../lib/recordingCleanup');
const { recordingOf, recordingsWithPhotos } = require('../lib/recordings');
const store = require('../lib/sqliteStore');
const vaultStore = require('../lib/vaultStore');

function usage(message) {
  console.error(
    `Error: ${message}\n\nUsage: bun scripts/recording-cleanup-report.js [--start-gb <number> --stop-gb <number>] [--hours <number>]`,
  );
  process.exit(2);
}

let options;
try {
  const text = { type: 'string' };
  options = parseArgs({ options: { 'start-gb': text, 'stop-gb': text, hours: text } }).values;
} catch (error) {
  usage(error.message);
}
const mediaDir = process.env.ROLLCALL_MEDIA_DIR;
if (!mediaDir) usage('ROLLCALL_MEDIA_DIR must be set');
// Neither matters for what would go, and this may be asked before they are on.
const settings = { hasTrashCleanup: true, hasTrashPhotos: true, logger: { warn: usage } };
const marks = cleanupMarks({
  start: options['start-gb'] ?? process.env.ROLLCALL_VAULT_RECORDINGS_START_GB,
  stop: options['stop-gb'] ?? process.env.ROLLCALL_VAULT_RECORDINGS_STOP_GB,
  ...settings,
});
const seconds = cleanupAge({
  hours: options.hours ?? process.env.ROLLCALL_VAULT_RECORDINGS_HOURS,
  ...settings,
});
if (!marks && !seconds) usage('give both marks or the hours, or set them in the environment');
const now = Math.floor(Date.now() / 1000);
// Only Rollcall itself starts it, so that a dry run does not.
const since = seconds ? store.get('recording-age', 'since') : null;

const { recordings, remove } = planCleanup({
  marks,
  ageLimit: since ? { seconds, since } : null,
  mediaDir,
  favorites: getFavorites(),
  unsaved: [],
  now,
});

const videos = (count) => `${count} video${count === 1 ? '' : 's'}`;
const sum = (list) =>
  `${videos(list.length)}, ${(list.reduce((total, { size }) => total + size, 0) / GB).toFixed(1)} GB`;
const day = ({ addedAt }) => new Date(addedAt * 1000).toISOString().slice(0, 10);
const kept = (reason) => recordings.filter(({ keep }) => keep === reason);
const lookalikes = vaultStore.list().filter(({ originalName, storageName }) => {
  const isVideo = [originalName, storageName].some(
    (name) => MEDIA_EXTS.get(/\.\w+$/.exec(name)?.[0].toLowerCase()) === 'video',
  );
  return isVideo && /^hp-/i.test(originalName) && !recordingOf(originalName);
});
const photographed = recordingsWithPhotos(mediaDir);

console.log(`Recordings from Hentai-Park in the Vault: ${sum(recordings)}.`);
console.log(`Favourites among them, which always stay: ${sum(kept('favorite'))}.`);
if (kept('restored').length)
  console.log(`Restored lately, which stay for now: ${sum(kept('restored'))}.`);
if (kept('unclear').length)
  console.log(`Without a usable date, which stay: ${sum(kept('unclear'))}.`);
console.log(
  `Left out because their name starts like one but is not clearly one: ${videos(lookalikes.length)}.`,
);
if (remove.length) {
  console.log(
    `Would be moved to the Vault trash: ${sum(remove)}, added from ${day(remove[0])} to ${day(remove.at(-1))}.`,
  );
  const without = remove.filter(({ recording }) => !photographed.has(recording));
  console.log(`Of those, still without photos in the Vault: ${videos(without.length)}.`);
} else console.log('Would be moved to the Vault trash: none.');
console.log(
  `Would be left: ${sum(recordings.filter((recording) => !remove.includes(recording)))}.`,
);
if (seconds) {
  const hours = `${seconds / 3600} hours`;
  const old = recordings.filter(({ keep, addedAt }) => !keep && addedAt <= now - seconds);
  const exempt = since ? old.filter(({ addedAt }) => addedAt < since) : old;
  console.log(`In the Vault for more than ${hours} and no favourite: ${sum(old)}.`);
  console.log(
    `Of those, added before the age limit was switched on, so left to the size marks: ${sum(exempt)}.`,
  );
  const lately = recordings.filter(({ addedAt }) => addedAt > now - 7 * 24 * 3600);
  console.log(`Added in the last 7 days, to see what to expect: ${sum(lately)}.`);
}
console.log('Dry run: nothing was changed.');
