'use strict';

// On-demand grid thumbnails — see the media-thumbnails-todo backlog item.
// The media grid used to point <img>/<video poster> straight at the
// full-res file; at library scale (hundreds-to-thousands of files) that's
// real bandwidth/memory per card. Generated lazily (first request for a
// given file wins) and cached to disk under mediaMeta.THUMBS_DIR — already
// served at /api/media/media-thumbs, previously only fed by TikTok
// cover/avatar re-hosting (mediaMeta.downloadThumb), reused here for the
// same reason it exists: a static mount this codebase already has, rather
// than adding a second one.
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

const THUMBS_DIR = mediaMeta.THUMBS_DIR;
const THUMB_SIZE = 480;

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

async function writeImageThumb(srcPath, destPath) {
    const buffer = await sharp(srcPath)
        .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'cover' })
        .jpeg({ quality: 80 })
        .toBuffer();
    fs.writeFileSync(destPath, buffer);
}

// Grabs one representative frame (10% into the clip, same heuristic
// dedupScanner.js's hashVideoFile uses) and resizes that.
async function writeVideoThumb(srcPath, destPath) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-thumb-'));
    const framePath = path.join(tempDir, 'frame.jpg');
    try {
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
        const seekTo = Number.isFinite(duration) && duration > 0 ? duration * 0.1 : 0;
        const result = await execFilePromise(
            'ffmpeg',
            ['-y', '-ss', String(seekTo), '-i', srcPath, '-frames:v', '1', '-q:v', '2', framePath],
            { timeout: 30000 },
        );
        if (result.err || !fs.existsSync(framePath)) throw new Error('frame grab failed');
        await writeImageThumb(framePath, destPath);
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
 */
async function getOrCreateThumb(absPath, relPath, type) {
    try {
        const srcStat = fs.statSync(absPath);
        const destName = thumbFilename(relPath);
        const destPath = path.join(THUMBS_DIR, destName);
        let needsGenerate = true;
        try {
            needsGenerate = fs.statSync(destPath).mtimeMs < srcStat.mtimeMs;
        } catch {
            // no cached thumb yet — generate below
        }
        if (needsGenerate) {
            fs.mkdirSync(THUMBS_DIR, { recursive: true });
            if (type === 'video') await writeVideoThumb(absPath, destPath);
            else await writeImageThumb(absPath, destPath);
        }
        return `/api/media/media-thumbs/${destName}`;
    } catch {
        return null;
    }
}

module.exports = { getOrCreateThumb, THUMB_SIZE };
