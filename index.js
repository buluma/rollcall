'use strict';

const faceIndexer = require('./lib/faceIndexer');
const faceSidecar = require('./lib/faceSidecarClient');
const { createFaceRoutes } = require('./lib/faceRoutes');
// Exported so a host app mounting createFaceRoutes() itself can pass
// mediaThumbsDir (and read/expire the same per-file metadata store the
// TikTok download path writes) without reaching into lib/ by path.
const mediaMeta = require('./lib/mediaMeta');
const tiktokClient = require('./lib/tiktokClient');
const tiktokScraper = require('./lib/tiktokProfileScraper');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');

module.exports = {
  faceIndexer,
  faceSidecar,
  mediaMeta,
  createFaceRoutes,
  tiktokClient,
  tiktokScraper,
  createTiktokRoutes,
  getFavorites: faceIndexer.getFavorites,
  toggleFavorite: faceIndexer.toggleFavorite,
  isFavorite: faceIndexer.isFavorite,
  getFavoriteMedia: faceIndexer.getFavoriteMedia,
  getSavedCollections: faceIndexer.getSavedCollections,
  saveCollection: faceIndexer.saveCollection,
  deleteSavedCollection: faceIndexer.deleteSavedCollection,
  deleteMediaFiles: faceIndexer.deleteMediaFiles,
};
