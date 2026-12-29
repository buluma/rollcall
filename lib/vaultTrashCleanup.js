'use strict';

const { createAlertOnce } = require('./alertOnce');
const store = require('./sqliteStore');
const vaultStore = require('./vaultStore');
const logger = require('./logger');

const NAMESPACE = 'vault-trash-cleanup';
const DAY = 24 * 60 * 60;
// These files are in no backup, and the system clock can be wrong. So a file
// found past its keep time waits this long, and goes only if it was past it
// back then too: a clock that is set right meanwhile deletes nothing.
const WAIT = 12 * 60 * 60;
const TITLE = 'Rollcall: Vault trash not cleaned up';

const files = (count) => `${count} file${count === 1 ? '' : 's'}`;

// Error messages can hold a file name, so only their code is passed on.
const codeOf = (error) => error.code || error.name;

/**
 * Deletes Vault files for good once they were in the trash for `keepDays`
 * (RC-172), or for the keep time of their own that some carry, except videos
 * whose photos are still to be saved (lib/trashPhotos.js).
 * Call tick() regularly; what it has to remember is in the database,
 * so restarts do not matter. `alert` sends { title, body } and resolves to
 * whether that worked, or is null.
 */
function createVaultTrashCleanup({ keepDays, alert }) {
  const report = createAlertOnce(NAMESPACE, alert);
  let running = false;

  const prune = (at, apply = false) =>
    vaultStore.pruneDeleted({ cutoffSeconds: at - keepDays * DAY, at, apply });
  const hasExpired = (at) =>
    prune(at).candidates.some(({ available, waiting }) => available && !waiting);

  // Returns the problem it ran into, null when all is well, or undefined when
  // that is not known because files are still waiting.
  function clean(now) {
    if (!hasExpired(now)) return null;
    const found = store.get(NAMESPACE, 'found');
    if (!found || found.keepDays !== keepDays || found.at > now || !hasExpired(found.at)) {
      store.set(NAMESPACE, { at: now, keepDays }, 'found');
      return undefined;
    }
    if (now - found.at < WAIT) return undefined;
    const { removed, failed } = prune(found.at, true);
    if (removed.length) {
      const megabytes = removed.reduce((sum, { size }) => sum + (size || 0), 0) / 1024 ** 2;
      logger.info(
        `Deleted ${files(removed.length)} (${megabytes.toFixed(1)} MB) from the Vault trash for good`,
      );
    }
    const codes = [...new Set(failed.map(({ error }) => codeOf(error)))].sort().join(', ');
    if (failed.length)
      logger.error(`${files(failed.length)} could not be deleted from the Vault trash (${codes})`);
    store.remove(NAMESPACE, 'found');
    if (!failed.length) return null;
    const one = failed.length === 1;
    return {
      key: `files: ${codes}`,
      title: TITLE,
      body: `${files(failed.length)} past ${one ? 'its' : 'their'} keep time could not be deleted from the Vault trash. ${one ? 'It stays' : 'They stay'} there and Rollcall tries again. See Rollcall's log.`,
    };
  }

  function attempt(now) {
    try {
      return clean(now);
    } catch (error) {
      logger.error(`Vault trash cleanup failed: ${codeOf(error)}`);
      return {
        key: `run: ${codeOf(error)}`,
        title: TITLE,
        body: "The Vault trash cleanup stopped with an error, so files past their keep time are still there. Rollcall tries again. See Rollcall's log.",
      };
    }
  }

  return {
    async tick(now = Math.floor(Date.now() / 1000)) {
      if (running) return;
      running = true;
      try {
        const problem = attempt(now);
        if (problem !== undefined) await report(problem);
      } catch (error) {
        logger.warn(`Vault trash alert could not be recorded: ${codeOf(error)}`);
      } finally {
        running = false;
      }
    },
  };
}

module.exports = { createVaultTrashCleanup };
