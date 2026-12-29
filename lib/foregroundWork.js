'use strict';

// Counts running jobs that someone waits for and that share this machine and
// the sidecar with background work, which should keep out of their way.
function createForegroundWork() {
  let running = 0;
  return {
    isActive: () => running > 0,
    /** Wraps an async function so that it counts as active until it settles. */
    track:
      (fn) =>
      async (...args) => {
        running++;
        try {
          return await fn(...args);
        } finally {
          running--;
        }
      },
  };
}

module.exports = { createForegroundWork };
