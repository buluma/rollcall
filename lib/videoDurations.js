'use strict';

// Lengths for videos whose metadata has none (RC-122). TikTok reports the
// length of a download; uploads and files copied in need reading once.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const mediaMeta = require('./mediaMeta');
const { MEDIA_EXTS } = require('./mediaScanner');

const PROBE_TIMEOUT_MS = 10_000;
// Every save rewrites all metadata, so lengths are saved in batches.
const SAVE_EVERY = 200;

/**
 * A video's length in seconds, or 0 when ffprobe cannot read one from the
 * file. Throws when ffprobe is missing or timed out, as a later try may work.
 */
function probeDuration(absPath) {
  const args = ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', absPath];
  return new Promise((resolve, reject) => {
    execFile('ffprobe', args, { timeout: PROBE_TIMEOUT_MS }, (err, stdout) => {
      // A number is ffprobe's own exit code: it ran and refused the file.
      if (err && typeof err.code !== 'number') return reject(err);
      const seconds = Number.parseFloat(stdout);
      resolve(!err && seconds > 0 ? seconds : 0);
    });
  });
}

/** Reads and stores every missing length. Returns how many files were read. */
async function fillVideoDurations({ mediaDir, probe = probeDuration, logger }) {
  const missing = Object.entries(mediaMeta.getSharedMediaMeta())
    .filter(
      ([rel, meta]) =>
        meta.duration == null && MEDIA_EXTS.get(path.extname(rel).toLowerCase()) === 'video',
    )
    .map(([rel]) => rel);
  let read = 0;
  let found = {};
  const save = () => {
    if (Object.keys(found).length) mediaMeta.recordDurations(found);
    found = {};
  };
  try {
    for (const rel of missing) {
      const absPath = path.join(mediaDir, rel);
      if (!fs.existsSync(absPath)) continue;
      try {
        found[rel] = Math.round((await probe(absPath)) * 100) / 100;
        read++;
      } catch (error) {
        logger.warn(`Could not read the length of ${rel}: ${error.message}`);
        // Without ffprobe every other file would fail the same way.
        if (error.code === 'ENOENT') break;
      }
      if (Object.keys(found).length >= SAVE_EVERY) save();
    }
  } finally {
    save();
  }
  if (read) logger.info(`Read the length of ${read} video(s)`);
  return read;
}

module.exports = { fillVideoDurations, probeDuration };
