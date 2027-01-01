'use strict';

// Standalone config for this package. Host apps set these via env vars in
// their own process before requiring this library, or point DATA_DIR
// elsewhere via options passed to faceIndexer.

function toBool(value, def) {
  if (value === undefined || value === '') return def;
  return String(value).toLowerCase() === 'true';
}

function toCount(value, def) {
  const count = Number(value);
  return Number.isInteger(count) && count > 0 ? count : def;
}

// 0 is off. Null for anything that is no count: someone wanted photos then, so
// it must not be taken for off.
function toTrashPhotos(value) {
  const count = Number(value || 0);
  return Number.isInteger(count) && count >= 0 ? Math.min(count, 6) : null;
}

const trashDays = process.env.ROLLCALL_VAULT_TRASH_DAYS;

module.exports = {
  // Where rollcall.sqlite, .rollcall/ crops, etc. live. Defaults to ./data
  // under the host process's cwd — override per host app.
  DATA_DIR: process.env.ROLLCALL_DATA_DIR || null,

  // Where the actual media files that "/media-files/<rel>" URLs point at
  // live on disk (faceIndexer.js's mediaUrlToPath resolves against this).
  // Falls back to DATA_DIR when unset, so one directory can serve both
  // purposes — only set this separately (as server.js does, from
  // ROLLCALL_MEDIA_DIR) if your media library and this package's own data
  // live in different places.
  MEDIA_ROOT: process.env.ROLLCALL_MEDIA_DIR || process.env.ROLLCALL_DATA_DIR || null,

  ROLLCALL_SIDECAR_URL: process.env.ROLLCALL_SIDECAR_URL || 'http://127.0.0.1:8011',
  // Photo picking uses this sidecar instead of the one above. Unset: the one above.
  ROLLCALL_PHOTO_SIDECAR_URL: process.env.ROLLCALL_PHOTO_SIDECAR_URL || null,
  // Photo picking uses this sidecar while its first choice is away. Unset: no backup.
  ROLLCALL_PHOTO_BACKUP_URL: process.env.ROLLCALL_PHOTO_BACKUP_URL || null,
  ROLLCALL_CLIP_BATCH_SIZE: Number(process.env.ROLLCALL_CLIP_BATCH_SIZE || 1),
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
  // How many faces of one person stay in the index (RC-202); 0 keeps them all.
  MAX_FACES_PER_PERSON: toCount(process.env.ROLLCALL_MAX_FACES_PER_PERSON, 0),
  ROLLCALL_VIDEO_MAX_FRAMES: Number(process.env.ROLLCALL_VIDEO_MAX_FRAMES || 3),
  ROLLCALL_VIDEO_MIN_SPACING_SEC: Number(process.env.ROLLCALL_VIDEO_MIN_SPACING_SEC || 2),
  // How long a deleted Vault file can be restored. The Vault trash page shows
  // it, and scripts/prune-vault-trash.js deletes what is older.
  VAULT_TRASH_DAYS: toCount(trashDays, 7),
  // Whether the standalone server deletes older files by itself (RC-172). Not
  // with a keep time it cannot read: a typo in 30 must not delete after 7 days.
  VAULT_TRASH_CLEANUP:
    toBool(process.env.ROLLCALL_VAULT_TRASH_CLEANUP, false) &&
    (!trashDays || toCount(trashDays, null) !== null),
  // How many photos are saved from a deleted Vault video on its last day (RC-182).
  // Unless it is 0, only a person can delete a video before that is done.
  VAULT_TRASH_PHOTOS: toTrashPhotos(process.env.ROLLCALL_VAULT_TRASH_PHOTOS),
  TIKTOK_WEB_BASE_URL: process.env.TIKTOK_WEB_BASE_URL || 'https://www.tiktok.com',
  TIKTOK_API_BASE_URL:
    process.env.TIKTOK_API_BASE_URL || 'https://api22-normal-c-alisg.tiktokv.com',

  // Paid tikwmapi.com key (https://tikwmapi.com) — optional. Powers the original
  // listing paths:
  // post listing when yt-dlp is unset or fails, and the Following tab when no
  // export is configured. Per-video resolve (lib/tiktokClient.js) stays on the
  // free, unauthenticated TikWM endpoint on purpose, since it's called once per
  // download and would burn through a metered quota far faster.
  TIKWM_API_KEY: process.env.TIKWM_API_KEY || null,
  TIKWM_API_BASE_URL: process.env.TIKWM_API_BASE_URL || 'https://api.tikwmapi.com',
  // Handle the sidebar's Following tab tracks by default (GET
  // /api/tiktok/following with no ?username= override).
  TIKWM_FOLLOWING_USERNAME: process.env.TIKWM_FOLLOWING_USERNAME || 'shadowwalker652',

  TIKTOK_YTDLP_PATH: process.env.TIKTOK_YTDLP_PATH || null,
  TIKTOK_GALLERY_DL_PATH: process.env.TIKTOK_GALLERY_DL_PATH || null,
  TIKTOK_FOLLOWING_EXPORT: process.env.TIKTOK_FOLLOWING_EXPORT || null,

  LOG_FORMAT: process.env.LOG_FORMAT || 'text',
};
