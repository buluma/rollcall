'use strict';

// Standalone config for this package. Host apps (MessageForge, TGDL, or a
// new bot) set these via env vars in their own process before requiring
// this library, or point DATA_DIR elsewhere via options passed to faceIndexer.

function toBool(value, def) {
    if (value === undefined || value === '') return def;
    return String(value).toLowerCase() === 'true';
}

module.exports = {
    // Where face-index.json, .faces/ crops, etc. live. Defaults to ./data
    // under the host process's cwd — override per host app.
    DATA_DIR: process.env.FACE_DATA_DIR || null,

    FACE_SIDECAR_URL: process.env.FACE_SIDECAR_URL || 'http://127.0.0.1:8011',
    FACE_SIDECAR_TIMEOUT_MS: Number(process.env.FACE_SIDECAR_TIMEOUT_MS || 60000),
    FACE_CLUSTER_TIMEOUT_MS: Number(process.env.FACE_CLUSTER_TIMEOUT_MS || 300000),
    FACE_CLUSTER_EPSILON: Number(process.env.FACE_CLUSTER_EPSILON || 1.05),
    FACE_CLUSTER_MIN_POINTS: Number(process.env.FACE_CLUSTER_MIN_POINTS || 2),
    FACE_PRIMARY_PATH_MODE: toBool(process.env.FACE_PRIMARY_PATH_MODE, false),
    FACE_SCAN_VIDEO: toBool(process.env.FACE_SCAN_VIDEO, false),
    FACE_VIDEO_MAX_FRAMES: Number(process.env.FACE_VIDEO_MAX_FRAMES || 3),
    FACE_VIDEO_MIN_SPACING_SEC: Number(process.env.FACE_VIDEO_MIN_SPACING_SEC || 2),

    LOG_FORMAT: process.env.LOG_FORMAT || 'text',
};
