'use strict';

// The sidecar the photo picker uses for one video. It is the usual one unless
// photos have a sidecar of their own, and a backup takes over while that one is
// away (a sleeping laptop, say).
//
// Only photo picking has this choice. Its sidecars can be far slower than the
// usual one, which is fine for photos but not for indexing a library, and they
// may lack text recognition (macOS only). All must run the same models.

const config = require('./config');
const faceSidecar = require('./faceSidecarClient');
const defaultLogger = require('./logger');

/**
 * Makes the sidecar for one video. The main one is asked first whether it is
 * there: a sleeping machine does not refuse calls, so each would wait out its
 * whole timeout. Once a video has moved to the backup, it stays there.
 */
function createPhotoSidecar({
  client = faceSidecar,
  url = config.ROLLCALL_PHOTO_SIDECAR_URL,
  backupUrl = config.ROLLCALL_PHOTO_BACKUP_URL,
  logger = defaultLogger,
} = {}) {
  if (!url && !backupUrl) return client;
  // Either may be on another machine, which cannot read this one's files.
  const main = url ? { url, pathMode: false } : {};
  const backup = { url: backupUrl, pathMode: false };
  let useBackup = backupUrl ? undefined : false;

  function moveToBackup(reason) {
    useBackup = true;
    logger.warn(`[photoSets] main sidecar is away (${reason}), using the backup for this video`);
  }

  async function choose() {
    useBackup = false;
    const health = await client.health(main);
    if (!health.ok && (await client.health(backup)).ok)
      moveToBackup(health.error || health.body?.error || 'not healthy');
  }

  const call =
    (method) =>
    async (input, opts = {}) => {
      if (useBackup === undefined) await choose();
      if (useBackup) return client[method](input, { ...opts, ...backup });
      const result = await client[method](input, { ...opts, ...main });
      // With a status, the sidecar did answer, and the backup would say the
      // same. Not for a 503: that machine could not load its model.
      const answered = result.status && result.status !== 503;
      if (result.ok || answered || !backupUrl) return result;
      moveToBackup(result.error);
      return client[method](input, { ...opts, ...backup });
    };

  return {
    detectObjects: call('detectObjects'),
    detectFaces: call('detectFaces'),
    embedImage: call('embedImage'),
  };
}

module.exports = { createPhotoSidecar };
