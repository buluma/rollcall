'use strict';

// Sends a copy of each recording that Rollcall moved to the Vault trash
// (lib/recordingCleanup.js) to a Telegram chat. vaultStore.pruneDeleted() keeps
// a recording until it is noted here as sent, so whatever goes wrong only makes
// it stay longer.

const { createAlertOnce } = require('./alertOnce');
const logger = require('./logger');
const vaultStore = require('./vaultStore');

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
// After this long a round ends, so that problems are noticed between rounds.
const ROUND = HOUR;
const TITLE = 'Rollcall: recordings not copied to Telegram';

// Error messages can hold a file name, so only their code is passed on.
const codeOf = (error) => error.code || error.name;
const plural = (count) => `${count} recording${count === 1 ? '' : 's'}`;

// Not while a failed try is recent: 1 hour, then 2, 4, 8 and so on up to a day.
function isDue({ copy }, now) {
  if (!copy) return true;
  const waited = now - copy.triedAt;
  // Negative after the clock was set back.
  return waited < 0 || waited >= Math.min(DAY, HOUR * 2 ** (copy.tries - 1));
}

// Problems that someone has to solve. Others may pass by themselves, and are
// only told about once recordings stay because of them.
const REASONS = {
  OFF: 'copies are switched off (ROLLCALL_VAULT_RECORDINGS_TELEGRAM)',
  TELEGRAM_NOT_CONNECTED: 'Rollcall is not signed in to Telegram (Maintenance → Telegram)',
  TELEGRAM_AUTH:
    'Telegram ended the session of Rollcall, so sign in again (Maintenance → Telegram)',
  TELEGRAM_DESTINATION: 'Rollcall cannot post to the Telegram chat',
};

function problemOf(code, waiting, now) {
  if (!waiting.length) return null;
  const stay = `${waiting.length === 1 ? 'It stays' : 'They stay'} in the Vault trash and ${waiting.length === 1 ? 'takes' : 'take'} up space until then.`;
  if (REASONS[code])
    return {
      key: code,
      title: TITLE,
      body: `${plural(waiting.length)} cannot be copied to Telegram: ${REASONS[code]}. ${stay}`,
    };
  const late = waiting.filter(({ expiresAt }) => expiresAt <= now);
  if (!late.length) return null;
  const refused = late.filter(({ copy }) => copy).length;
  return {
    key: refused ? 'refused' : 'late',
    title: TITLE,
    body: [
      `${plural(late.length)} past ${late.length === 1 ? 'its' : 'their'} keep time could not be copied to Telegram yet.`,
      ...(refused
        ? [
            `${refused} cannot be sent as ${refused === 1 ? 'it is' : 'they are'}: restore ${refused === 1 ? 'it or delete it' : 'them or delete them'} on the Vault trash page.`,
          ]
        : []),
      `${stay} See Rollcall's log.`,
    ].join(' '),
  };
}

/**
 * Call tick() regularly; what it has to remember is in the database, so
 * restarts do not matter. One that is cut off while it is sent goes again.
 *
 * @param {object} options
 * @param {string | null} options.chat - or null to only tell about recordings that wait for a copy.
 * @param {ReturnType<typeof import('./telegramUpload').createTelegramUploads> | null} options.uploads
 * @param {((message: { title: string, body: string }) => Promise<boolean>) | null} options.alert
 * @param {() => number} [options.clock] - the time in Unix seconds.
 */
function createRecordingCopies({
  chat,
  uploads,
  alert,
  clock = () => Math.floor(Date.now() / 1000),
}) {
  const report = createAlertOnce('recording-copies', alert);
  let running = false;

  async function sendAll() {
    if (!vaultStore.trashedWithoutCopy().length) return null;
    if (!chat || !uploads) return 'OFF';
    const startedAt = clock();
    let sent = 0;
    try {
      return await uploads.sendFiles({
        destination: chat,
        // Chosen anew each time: one may just have been restored.
        next() {
          const now = clock();
          if (now - startedAt >= ROUND) return null;
          const file = vaultStore.trashedWithoutCopy().find((item) => isDue(item, now));
          return file ? { ...file, caption: file.name } : null;
        },
        onSent(file) {
          vaultStore.setTrashCopy(file, { done: true });
          sent++;
        },
        onFailed(file, code) {
          logger.warn(`A trashed recording could not be copied to Telegram, so it stays (${code})`);
          vaultStore.setTrashCopy(file, {
            triedAt: clock(),
            tries: (file.copy?.tries || 0) + 1,
            code,
          });
        },
      });
    } finally {
      if (sent) logger.info(`Copied ${plural(sent)} from the Vault trash to Telegram`);
    }
  }

  return {
    async tick() {
      if (running) return;
      running = true;
      try {
        const code = await sendAll();
        if (code === 'TELEGRAM_STOPPED') return;
        if (code) logger.warn(`Recordings are not copied to Telegram: ${code}`);
        await report(problemOf(code, vaultStore.trashedWithoutCopy(), clock()));
      } catch (error) {
        logger.error(`Copying recordings to Telegram failed: ${codeOf(error)}`);
      } finally {
        running = false;
      }
    },
  };
}

module.exports = { createRecordingCopies };
