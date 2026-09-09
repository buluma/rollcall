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

    // Where the actual media files that "/media-files/<rel>" URLs point at
    // live on disk (faceIndexer.js's mediaUrlToPath resolves against this).
    // Falls back to DATA_DIR when unset, matching the historical
    // MessageForge convention of one directory serving both purposes —
    // only set this separately (as server.js does, from FACE_MEDIA_DIR) if
    // your media library and this package's own data live in different
    // places.
    MEDIA_ROOT: process.env.FACE_MEDIA_DIR || process.env.FACE_DATA_DIR || null,

    FACE_SIDECAR_URL: process.env.FACE_SIDECAR_URL || 'http://127.0.0.1:8011',
    FACE_SIDECAR_TIMEOUT_MS: Number(process.env.FACE_SIDECAR_TIMEOUT_MS || 60000),
    FACE_CLUSTER_TIMEOUT_MS: Number(process.env.FACE_CLUSTER_TIMEOUT_MS || 300000),
    // 1.05 was measurably too loose: on real buffalo_l embeddings from this
    // deployment, three different people's faces landed 1.035-1.31 apart
    // (L2) and 1.05 let one of those pairs (1.0352) merge into one person.
    // Same-person faces in that same sample landed 0.665-0.945 apart. 0.98
    // sits in the gap between the two, based on that measured data — not a
    // general benchmark, so a different embedding distribution may still
    // need retuning.
    FACE_CLUSTER_EPSILON: Number(process.env.FACE_CLUSTER_EPSILON || 0.98),
    FACE_CLUSTER_MIN_POINTS: Number(process.env.FACE_CLUSTER_MIN_POINTS || 2),
    FACE_PRIMARY_PATH_MODE: toBool(process.env.FACE_PRIMARY_PATH_MODE, false),
    FACE_SCAN_VIDEO: toBool(process.env.FACE_SCAN_VIDEO, true),
    FACE_VIDEO_MAX_FRAMES: Number(process.env.FACE_VIDEO_MAX_FRAMES || 3),
    FACE_VIDEO_MIN_SPACING_SEC: Number(process.env.FACE_VIDEO_MIN_SPACING_SEC || 2),

    // Max Hamming distance (out of 64 bits) between two files' dHash for
    // dedupScanner.js to treat them as the same underlying content. Picked
    // as a conservative middle ground for re-encoded reposts (different
    // resolution/bitrate/container shifts a handful of bits) without
    // starting to lump together merely-similar-looking clips.
    DEDUP_HAMMING_THRESHOLD: Number(process.env.DEDUP_HAMMING_THRESHOLD || 10),

    LOG_FORMAT: process.env.LOG_FORMAT || 'text',
};
