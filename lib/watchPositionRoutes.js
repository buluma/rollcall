'use strict';

// Where videos were left (RC-197), mounted by createFaceRoutes as
// /watch-position. While the Vault is locked its videos are refused.

const fs = require('fs');
const path = require('path');
const vaultStore = require('./vaultStore');

/**
 * @param {object} router
 * @param {object} deps
 * @param {ReturnType<typeof import('./watchPositionStore').createWatchPositionStore>} deps.store
 * @param {string} deps.mediaDataDir
 * @param {Map<string, string>} deps.mediaExts
 * @param {(req: object) => boolean} deps.isVaultUnlocked
 */
function registerWatchPositionRoutes(router, { store, mediaDataDir, mediaExts, isVaultUnlocked }) {
  // The path of the video that is asked about, or null after answering why not.
  function videoOf(req, res, url) {
    const rel = vaultStore.relFromUrl(url);
    if (!rel || mediaExts.get(path.extname(rel).toLowerCase()) !== 'video')
      res.status(400).json({ error: 'url must be a library video' });
    else if (!isVaultUnlocked(req) && vaultStore.isVaulted(rel))
      res.status(403).json({ error: 'Vault locked' });
    else if (!fs.existsSync(path.join(mediaDataDir, rel)))
      res.status(404).json({ error: 'not found' });
    else return rel;
    return null;
  }

  router.get('/watch-position', (req, res) => {
    const rel = videoOf(req, res, req.query.url);
    if (rel) res.json({ position: store.get(rel) });
  });

  router.put('/watch-position', (req, res) => {
    const { url, position, duration } = req.body || {};
    const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    if (!isTime(position) || !isTime(duration) || !duration)
      return res.status(400).json({ error: 'position and duration must be numbers of seconds' });
    const rel = videoOf(req, res, url);
    if (!rel) return;
    res.json({ ok: true, finished: store.set(rel, Math.min(position, duration), duration) });
  });
}

module.exports = { registerWatchPositionRoutes };
