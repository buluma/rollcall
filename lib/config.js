'use strict';

// Standalone config for this package. Host apps (MessageForge, TGDL, or a
// new bot) set these via env vars in their own process before requiring
// this library, or point DATA_DIR elsewhere via options passed to faceIndexer.

function toBool(value, def) {
  if (value === undefined || value === '') return def;
  return String(value).toLowerCase() === 'true';
}

module.exports = {
  // Where rollcall.sqlite, .rollcall/ crops, etc. live. Defaults to ./data
  // under the host process's cwd — override per host app.
  DATA_DIR: process.env.ROLLCALL_DATA_DIR || null,

  // Where the actual media files that "/media-files/<rel>" URLs point at
  // live on disk (faceIndexer.js's mediaUrlToPath resolves against this).
  // Falls back to DATA_DIR when unset, matching the historical
  // MessageForge convention of one directory serving both purposes —
  // only set this separately (as server.js does, from ROLLCALL_MEDIA_DIR) if
  // your media library and this package's own data live in different
  // places.
  MEDIA_ROOT: process.env.ROLLCALL_MEDIA_DIR || process.env.ROLLCALL_DATA_DIR || null,

  ROLLCALL_SIDECAR_URL: process.env.ROLLCALL_SIDECAR_URL || 'http://127.0.0.1:8011',
  ROLLCALL_SIDECAR_TIMEOUT_MS: Number(process.env.ROLLCALL_SIDECAR_TIMEOUT_MS || 60000),
  ROLLCALL_CLUSTER_TIMEOUT_MS: Number(process.env.ROLLCALL_CLUSTER_TIMEOUT_MS || 300000),
  // 1.05 was measurably too loose: on real buffalo_l embeddings from this
  // deployment, three different people's faces landed 1.035-1.31 apart
  // (L2) and 1.05 let one of those pairs (1.0352) merge into one person.
  // Same-person faces in that same sample landed 0.665-0.945 apart. 0.98
  // sits in the gap between the two, based on that measured data — not a
  // general benchmark, so a different embedding distribution may still
  // need retuning.
  ROLLCALL_CLUSTER_EPSILON: Number(process.env.ROLLCALL_CLUSTER_EPSILON || 0.98),
  ROLLCALL_CLUSTER_MIN_POINTS: Number(process.env.ROLLCALL_CLUSTER_MIN_POINTS || 2),
  ROLLCALL_PRIMARY_PATH_MODE: toBool(process.env.ROLLCALL_PRIMARY_PATH_MODE, false),
  ROLLCALL_SCAN_VIDEO: toBool(process.env.ROLLCALL_SCAN_VIDEO, true),
  ROLLCALL_VIDEO_MAX_FRAMES: Number(process.env.ROLLCALL_VIDEO_MAX_FRAMES || 3),
  ROLLCALL_VIDEO_MIN_SPACING_SEC: Number(process.env.ROLLCALL_VIDEO_MIN_SPACING_SEC || 2),
  TIKTOK_WEB_BASE_URL: process.env.TIKTOK_WEB_BASE_URL || 'https://www.tiktok.com',
  TIKTOK_API_BASE_URL:
    process.env.TIKTOK_API_BASE_URL || 'https://api22-normal-c-alisg.tiktokv.com',

  // Paid tikwmapi.com key (https://tikwmapi.com) — optional. Only powers
  // lib/tiktokProfileScraper.js's fetchPostsViaTikwmApi(), the one real
  // video-list source for POST /tiktok/download-profile (TikTok's own
  // internal post-listing API is dead, see that file's docstring). Not
  // used by per-video resolve/download (lib/tiktokClient.js) — that stays
  // on the free, unauthenticated TikWM endpoint on purpose, since it's
  // called once per download and would burn through a metered free-tier
  // quota (1000 req/month as of writing) far faster than a handful of
  // calls per profile-ingest does — fetchAllPostsViaTikwmApi() now pages
  // through up to TIKWM_MAX_PAGES calls per /download-profile request
  // (one billed unit each) instead of the fixed one-call cost this had
  // before pagination existed. Unset means /download-profile's post-
  // listing stays broken, same as before this existed.
  TIKWM_API_KEY: process.env.TIKWM_API_KEY || null,
  TIKWM_API_BASE_URL: process.env.TIKWM_API_BASE_URL || 'https://api.tikwmapi.com',

  // Handle the sidebar's Following tab tracks by default (GET
  // /api/tiktok/following with no ?username= override) — same paid
  // tikwmapi.com key/base URL above powers it.
  TIKWM_FOLLOWING_USERNAME: process.env.TIKWM_FOLLOWING_USERNAME || 'shadowwalker652',

  LOG_FORMAT: process.env.LOG_FORMAT || 'text',
};
