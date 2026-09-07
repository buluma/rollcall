'use strict';

const faceIndexer = require('./lib/faceIndexer');
const faceSidecar = require('./lib/faceSidecarClient');
const { createFaceRoutes } = require('./lib/faceRoutes');
const tiktokClient = require('./lib/tiktokClient');
const tiktokScraper = require('./lib/tiktokProfileScraper');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');

module.exports = {
    faceIndexer,
    faceSidecar,
    createFaceRoutes,
    tiktokClient,
    tiktokScraper,
    createTiktokRoutes,
};
