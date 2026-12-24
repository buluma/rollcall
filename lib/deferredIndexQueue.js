'use strict';

const logger = require('./logger');

// The sidecar runs on a laptop that can sleep for hours (RC-69). Files whose
// indexing failed for a reason that may pass are parked here, keyed by URL so a
// file is held once however many batches carried it, and handed back to
// `requeue` on one timer that backs off up to the cap, rather than dropped.
const DEFERRED_INDEX_RETRY_MS = 60_000;
const MAX_DEFERRED_INDEX_RETRY_MS = 30 * 60_000;

function createDeferredIndexQueue(requeue) {
  const deferred = new Map();
  let timer = null;
  let nextDelay = DEFERRED_INDEX_RETRY_MS;

  return {
    defer(files) {
      for (const file of files) deferred.set(file.url, file);
      if (timer) return;
      const delay = nextDelay;
      nextDelay = Math.min(delay * 2, MAX_DEFERRED_INDEX_RETRY_MS);
      logger.warn(`deferring ${deferred.size} file(s) for indexing; retrying in ${delay / 1000}s`);
      timer = setTimeout(() => {
        timer = null;
        const files = Array.from(deferred.values());
        deferred.clear();
        requeue(files);
      }, delay);
      timer.unref?.();
    },
    // Call after a run succeeds, so the next failure starts with a short wait.
    resetBackoff() {
      nextDelay = DEFERRED_INDEX_RETRY_MS;
    },
  };
}

module.exports = { createDeferredIndexQueue };
