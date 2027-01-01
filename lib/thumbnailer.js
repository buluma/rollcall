'use strict';

// On-demand grid thumbnails — see the media-thumbnails-todo backlog item.
// The media grid used to point <img>/<video poster> straight at the
// full-res file; at library scale (hundreds-to-thousands of files) that's
// real bandwidth/memory per card. Generated lazily (first request for a
// given file wins) and cached to disk under whatever directory
// createFaceRoutes() mounts at /media-thumbs (mediaMeta.THUMBS_DIR by
// default — already existed, previously only fed by TikTok cover/avatar
// re-hosting via mediaMeta.downloadThumb — reused here rather than adding a
// second static mount) — see getOrCreateThumb's `thumbsDir` param below.
//
// Reuses sharp for the resize (same cover-fit + jpeg approach
// faceIndexer.js's writeFaceCrop uses for face crops, just a larger target)
// and ffmpeg's single-frame-grab for video (same approach dedupScanner.js's
// hashVideoFile uses to get a representative frame to hash) — no new
// dependency.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const sharp = require('sharp');
const mediaMeta = require('./mediaMeta');

const THUMB_SIZE = 480;
// Limit simultaneous decoders across all requests, and share work for the
// same destination. Cached thumbnails never wait for a generation slot.
const MAX_GENERATIONS = 2;
let activeGenerations = 0;
const generationQueue = [];
const inFlight = new Map();
async function withGenerationSlot(work) {
  if (activeGenerations >= MAX_GENERATIONS)
    await new Promise((resolve) => generationQueue.push(resolve));
  else activeGenerations++;
  try {
    return await work();
  } finally {
    const next = generationQueue.shift();
    if (next) next();
    else activeGenerations--;
  }
}

function execFilePromise(command, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(command, args, opts, (err, stdout, stderr) => {
      resolve({ err, stdout, stderr });
    });
  });
}

// Flat, collision-safe filename for relPath — a relPath can carry
// subdirectories (mediaScanner.js's walk is recursive) or unicode, neither
// of which is safe as a single path segment under THUMBS_DIR, and a hash
// sidesteps ever colliding with tiktokDownload.js's own
// `${base}-cover.jpg`/`${base}-avatar.jpg` names already living in that
// same directory.
function thumbFilename(relPath) {
  const hash = crypto.createHash('sha1').update(relPath).digest('hex');
  return `grid-${hash}.jpg`;
}

const frameThumbKey = (relPath, frame) => `album-frame:${frame}:${relPath}`;

/** Deletes the thumbnail of one moment of a video, which is made again when asked for. */
function removeFrameThumb(relPath, frame, thumbsDir = mediaMeta.THUMBS_DIR) {
  fs.rmSync(path.join(thumbsDir, thumbFilename(frameThumbKey(relPath, frame))), { force: true });
}

async function writeImageThumb(srcPath, destPath, full = false) {
  // sharp doesn't auto-orient by EXIF Orientation before resize() — a
  // portrait photo from a phone (stored landscape with an Orientation
  // tag, as most are) would otherwise resize on the raw, un-rotated
  // pixels and come out sideways. rotate() with no argument reads that
  // tag, applies it, then strips it (matches .jpeg() already stripping
  // the rest of the metadata below).
  const buffer = await sharp(srcPath)
    .rotate()
    .resize(THUMB_SIZE, THUMB_SIZE, { fit: full ? 'inside' : 'cover', withoutEnlargement: full })
    .jpeg({ quality: 80 })
    .toBuffer();
  fs.writeFileSync(destPath, buffer);
}

// Grabs one representative frame (10% into the clip, same heuristic
// dedupScanner.js's hashVideoFile uses) and resizes that.
async function writeVideoThumb(srcPath, destPath, full = false, frame = null) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-thumb-'));
  const framePath = path.join(tempDir, 'frame.jpg');
  try {
    let seekTo = frame;
    if (seekTo === null) {
      const probe = await execFilePromise(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          srcPath,
        ],
        { timeout: 10000 },
      );
      const duration = Number.parseFloat(probe.stdout);
      seekTo = Number.isFinite(duration) && duration > 0 ? duration * 0.1 : 0;
    }
    const result = await execFilePromise(
      'ffmpeg',
      [
        '-y',
        '-ss',
        String(seekTo),
        '-threads',
        '1',
        '-i',
        srcPath,
        '-frames:v',
        '1',
        '-threads',
        '1',
        '-q:v',
        '2',
        framePath,
      ],
      { timeout: 30000 },
    );
    if (result.err || !fs.existsSync(framePath)) throw new Error('frame grab failed');
    await writeImageThumb(framePath, destPath, full);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Returns the /api/media/media-thumbs/<name> URL for relPath's grid
 * thumbnail, generating (or regenerating, if the source file is newer than
 * the cached thumb — a replaced/re-encoded file at the same relPath
 * shouldn't serve a stale thumbnail forever) it first. Returns null, not a
 * throw, on any failure — the caller falls back to the original file, same
 * as before this existed.
 *
 * `thumbsDir` must be the same directory createFaceRoutes() mounted at
 * /media-thumbs (mediaMeta.THUMBS_DIR by default, matching how server.js
 * wires the two, but a host app can pass createFaceRoutes() a different
 * mediaThumbsDir — this has to write there too, or the URL returned below
 * 404s against whatever's actually being served).
 */
async function getOrCreateThumb(
  absPath,
  relPath,
  type,
  thumbsDir = mediaMeta.THUMBS_DIR,
  full = false,
  frame = null,
) {
  try {
    const srcStat = fs.statSync(absPath);
    const cacheKey =
      frame !== null ? frameThumbKey(relPath, frame) : full ? `album:${relPath}` : relPath;
    const destName = thumbFilename(cacheKey);
    const destPath = path.join(thumbsDir, destName);
    let needsGenerate = true;
    try {
      needsGenerate = fs.statSync(destPath).mtimeMs < srcStat.mtimeMs;
    } catch {
      // no cached thumb yet — generate below
    }
    if (needsGenerate) {
      let job = inFlight.get(destPath);
      if (!job) {
        job = withGenerationSlot(async () => {
          // The source may have changed while this request was queued.
          const before = fs.statSync(absPath);
          fs.mkdirSync(thumbsDir, { recursive: true });
          const tempPath = path.join(thumbsDir, `.tmp-${crypto.randomUUID()}.jpg`);
          try {
            if (type === 'video') await writeVideoThumb(absPath, tempPath, full, frame);
            else await writeImageThumb(absPath, tempPath, full);
            const after = fs.statSync(absPath);
            if (before.mtimeMs !== after.mtimeMs || before.size !== after.size)
              throw new Error('source changed during thumbnail generation');
            fs.renameSync(tempPath, destPath);
          } finally {
            try {
              fs.unlinkSync(tempPath);
            } catch {
              /* already renamed or absent */
            }
          }
        });
        inFlight.set(destPath, job);
        job
          .finally(() => {
            if (inFlight.get(destPath) === job) inFlight.delete(destPath);
          })
          .catch(() => {});
      }
      await job;
      // A caller may have requested a newer revision while an older job ran.
      const current = fs.statSync(absPath);
      if (current.mtimeMs !== srcStat.mtimeMs || current.size !== srcStat.size) {
        return getOrCreateThumb(absPath, relPath, type, thumbsDir, full, frame);
      }
    }
    return `/api/media/media-thumbs/${destName}`;
  } catch {
    return null;
  }
}

module.exports = { getOrCreateThumb, removeFrameThumb, thumbFilename, THUMB_SIZE };
