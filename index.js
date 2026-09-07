'use strict';

const faceIndexer = require('./lib/faceIndexer');
const faceSidecar = require('./lib/faceSidecarClient');
const { createFaceRoutes } = require('./lib/faceRoutes');

module.exports = {
    faceIndexer,
    faceSidecar,
    createFaceRoutes,
};
