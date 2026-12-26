'use strict';

// The sidecar the photo picker uses for one video: the usual one, or a backup
// on another machine while the usual one is away (a sleeping laptop, say).
//
// Only photo picking has a backup. It can be far slower than the main sidecar,
// which is fine for photos but not for indexing a library, and it may lack
// text recognition (macOS only). Both must run the same models.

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
  backupUrl = config.ROLLCALL_PHOTO_BACKUP_URL,
  logger = defaultLogger,
} = {}) {
  if (!backupUrl) return client;
  const backup = { url: backupUrl };
  let useBackup;

  function moveToBackup(reason) {
    useBackup = true;
    logger.warn(`[photoSets] main sidecar is away (${reason}), using the backup for this video`);
  }

  async function choose() {
    useBackup = false;
    const main = await client.health();
    if (!main.ok && (await client.health(backup)).ok)
      moveToBackup(main.error || main.body?.error || 'not healthy');
  }

  const call =
    (method) =>
    async (input, opts = {}) => {
      // The backup cannot read this machine's files.
      const onBackup = () => client[method](input, { ...opts, ...backup, pathMode: false });
      if (useBackup === undefined) await choose();
      if (useBackup) return onBackup();
      const result = await client[method](input, opts);
      // With a status, the sidecar did answer, and the backup would say the same.
      if (result.ok || result.status) return result;
      moveToBackup(result.error);
      return onBackup();
    };

  return {
    detectObjects: call('detectObjects'),
    detectFaces: call('detectFaces'),
    embedImage: call('embedImage'),
  };
}

module.exports = { createPhotoSidecar };
