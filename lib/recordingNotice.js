'use strict';

// Says once a day how many Hentai-Park recordings are about to go to the Vault
// trash because of their age (lib/recordingCleanup.js), while there is time to
// make some of them favourites.

const logger = require('./logger');
const { GB, leavesAt } = require('./recordingCleanup');
const { listRecordings } = require('./recordings');
const store = require('./sqliteStore');

const NAMESPACE = 'recording-notice';
const HOUR = 60 * 60;
const DAY = 24 * HOUR;
// Longer than the time between two notices, so that none falls in between.
const AHEAD = DAY + HOUR;

/**
 * Call tick() regularly; when it last sent one is in the database.
 *
 * @param {object} options
 * @param {{ seconds: number, since: number }} options.ageLimit
 * @param {string} options.mediaDir
 * @param {() => string[]} options.getFavorites
 * @param {() => string[]} options.getUnsaved - URLs of videos with photos that wait to be saved.
 * @param {boolean} options.hasCopies - whether they are copied to Telegram before they are deleted.
 * @param {((message: { title: string, body: string }) => Promise<boolean>) | null} options.alert
 * @param {() => number} [options.clock] - the time in Unix seconds.
 */
function createRecordingNotice({
  ageLimit,
  mediaDir,
  getFavorites,
  getUnsaved,
  hasCopies,
  alert,
  clock = () => Math.floor(Date.now() / 1000),
}) {
  async function send() {
    const now = clock();
    const last = store.get(NAMESPACE, 'at');
    if (!alert || (last <= now && now - last < DAY)) return;
    const leaving = listRecordings({
      mediaDir,
      favorites: getFavorites(),
      unsaved: getUnsaved(),
      now,
    }).filter((recording) => {
      const time = leavesAt(recording, ageLimit);
      return time !== null && time <= now + AHEAD;
    });
    if (!leaving.length) return;
    const one = leaving.length === 1;
    const size = leaving.reduce((sum, recording) => sum + recording.size, 0) / GB;
    const isDelivered = await alert({
      title: `Rollcall: ${leaving.length} recording${one ? '' : 's'} about to go`,
      body: `${leaving.length} recording${one ? '' : 's'} (${size.toFixed(1)} GB) ${one ? 'goes' : 'go'} to the Vault trash within a day. Make ${one ? 'it a favourite' : 'those you want favourites'} to keep ${one ? 'it' : 'them'}. The others are deleted for good about two days later${hasCopies ? ', once Telegram has a copy' : ''}.`,
    });
    if (isDelivered) store.set(NAMESPACE, now, 'at');
  }

  let running = false;
  return {
    async tick() {
      if (running) return;
      running = true;
      try {
        await send();
      } catch (error) {
        logger.warn(`Notice about recordings failed: ${error.code || error.name}`);
      } finally {
        running = false;
      }
    },
  };
}

module.exports = { createRecordingNotice };
