'use strict';

// The pictures on media cards (RC-192). thumbnailer.js crops every file to a
// square, and a portrait card then crops that again: in a sample of 160 videos
// this hid at least a fifth of the main face on 50 of the 114 cards with a face.
// These pictures keep the whole frame. The square ones stay as they are, since
// smart search and the outdoors filter were tuned on them.
//
// A video shows the frame at 10%, as before, unless that frame is dark or shows
// no face while another moment does. In a blind comparison those other moments
// won 13 of 16 times. One that was only sharper won 2 of 5, so sharpness alone
// never changes the moment.
//
// The work is done in the background. A card keeps its square thumbnail until
// its picture is there. One json_store row per file says what was made; without
// the face service a video gets its picture at 10% and is looked at again later.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const sharp = require('sharp');
const mediaMeta = require('./mediaMeta');
const sqliteStore = require('./sqliteStore');
const faceSidecarClient = require('./faceSidecarClient');
const { measureFrontalness, measureSharpness, toRegion } = require('./photoSetPicker');
const { THUMBNAIL_POSITION } = require('./sceneFrames');
const { thumbFilename } = require('./thumbnailer');
const { probeDuration } = require('./videoDurations');

const NAMESPACE = 'card-pictures';
// Bump when the pictures or the way a moment is chosen changes.
const PICTURE_VERSION = 1;
// A portrait card is 9:16. Every picture covers this, so that none is enlarged
// on a card, and its longer side ends at MAX_SIDE: a card shows only the middle
// of a panorama anyway.
const CARD_WIDTH = 360;
const CARD_HEIGHT = 640;
const MAX_SIDE = 1280;

// Where else in a video to look, as shares of its length.
const OTHER_POSITIONS = [0.02, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
// Frames are read with this as their shorter side, and measured within a
// MEASURE_WIDTH by MEASURE_HEIGHT box.
const FRAME_SIZE = 480;
const MEASURE_WIDTH = 270;
const MEASURE_HEIGHT = 480;
const FACE_SIZE = 112;
// Smaller or less certain detections are not a face that a card shows.
const MIN_FACE_SCORE = 0.6;
const MIN_FACE_SHARE = 0.004;
// A new moment needs a face at least this large, and must not be much blurrier.
const MIN_NEW_FACE_SHARE = 0.008;
const MIN_NEW_SHARPNESS = 0.6;

const MAX_ROUND_MS = 8 * 60_000;
const BUSY_CHECK_MS = 1000;
const MAX_ATTEMPTS = 3;
const FFMPEG_TIMEOUT_MS = 30_000;
const FFMPEG_PRIORITY = os.constants.priority.PRIORITY_LOW;
// Answers about this one frame. Any other failure counts as an outage.
const PICTURE_ERRORS = new Set(['image_decode_failed', 'image_too_large']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const relOf = (url) => decodeURIComponent(url.slice('/media-files/'.length));
const cardFilename = (relPath) => thumbFilename(`card:${relPath}`);

class SidecarAway extends Error {}

/** The url of a file's card picture, or null while there is none for this version of it. */
function cardPictureUrl(absPath, relPath, picturesDir = mediaMeta.THUMBS_DIR) {
  const name = cardFilename(relPath);
  try {
    const made = fs.statSync(path.join(picturesDir, name)).mtimeMs;
    return made >= fs.statSync(absPath).mtimeMs ? `/api/media/media-thumbs/${name}` : null;
  } catch {
    return null;
  }
}

// Path of a picture -> { mtimeMs, ratio }, as a gallery asks for the same ones often.
const ratios = new Map();

/** Width / height of a file's card picture, or null while there is none. */
async function cardPictureRatio(relPath, picturesDir = mediaMeta.THUMBS_DIR) {
  const picture = path.join(picturesDir, cardFilename(relPath));
  try {
    const { mtimeMs } = await fs.promises.stat(picture);
    const known = ratios.get(picture);
    if (known?.mtimeMs === mtimeMs) return known.ratio;
    // From memory, as sharp may remember an older file of the same name.
    const { width, height } = await sharp(await fs.promises.readFile(picture)).metadata();
    const ratio = Math.round((width / height) * 1000) / 1000;
    ratios.set(picture, { mtimeMs, ratio });
    return ratio;
  } catch {
    return null;
  }
}

async function renderCard(source) {
  const { width, height } = (await sharp(source).metadata()).autoOrient;
  const scale = Math.min(1, Math.max(CARD_WIDTH / width, CARD_HEIGHT / height));
  const side = (value) => Math.max(1, Math.min(MAX_SIDE, Math.round(value * scale)));
  return sharp(source)
    .rotate()
    .resize(side(width), side(height), { fit: 'cover' })
    .jpeg({ quality: 80 })
    .toBuffer();
}

/**
 * Saves one frame as a JPEG and returns its path, or null when there is none.
 * `keyframe` takes the first keyframe from there on, which is cheaper to read.
 */
function grabFrame(videoPath, seconds, outPath, { keyframe = false } = {}) {
  const args = [
    ...['-nostdin', '-v', 'error', ...(keyframe ? ['-skip_frame', 'nokey'] : [])],
    ...['-ss', seconds.toFixed(3), '-threads', '1', '-i', videoPath, '-map', '0:v:0'],
    ...['-vf', `scale=${FRAME_SIZE}:${FRAME_SIZE}:force_original_aspect_ratio=increase`],
    ...['-frames:v', '1', '-threads', '1', '-q:v', '2', '-y', outPath],
  ];
  return new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', args, { timeout: FFMPEG_TIMEOUT_MS }, (err) => {
      // ffmpeg's own message holds the file name, which callers may log.
      if (err && typeof err.code !== 'number')
        return reject(new Error(`ffmpeg: ${err.killed ? 'timed out' : err.code}`));
      resolve(!err && fs.existsSync(outPath) ? outPath : null);
    });
    try {
      os.setPriority(child.pid, FFMPEG_PRIORITY);
    } catch {
      // It never started or has already finished; the callback reports which.
    }
  });
}

async function readGrey(image) {
  const { data, info } = await image.greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

const meanOf = (data) => data.reduce((sum, value) => sum + value, 0) / data.length;

async function measureFrame(framePath) {
  const grey = await readGrey(
    sharp(framePath).resize(MEASURE_WIDTH, MEASURE_HEIGHT, { fit: 'inside' }),
  );
  const { data, width, height } = grey;
  const mean = meanOf(data);
  const variance = data.reduce((sum, value) => sum + (value - mean) ** 2, 0) / data.length;
  const shareOf = (keep) =>
    data.reduce((count, value) => count + (keep(value) ? 1 : 0), 0) / data.length;
  return {
    path: framePath,
    brightness: mean / 255,
    contrast: Math.sqrt(variance) / 128,
    shadows: shareOf((value) => value <= 5),
    highlights: shareOf((value) => value >= 250),
    sharpness: measureSharpness(data, width, height),
  };
}

/** The faces a card would show, largest first. Throws SidecarAway without an answer. */
async function findFaces(framePath, sidecar) {
  const result = await sidecar.detectFaces(framePath, { embed: false });
  if (!result.ok) {
    if (PICTURE_ERRORS.has(result.error)) return [];
    throw new SidecarAway(result.error);
  }
  // With embedding disabled, only the raw reply contains the boxes.
  if (!Array.isArray(result.body?.faces)) throw new SidecarAway('invalid answer');
  const size = await sharp(framePath).metadata();
  const faces = [];
  for (const face of result.body.faces) {
    const share = (face.w * face.h) / (size.width * size.height);
    if (!(face.score >= MIN_FACE_SCORE && share >= MIN_FACE_SHARE)) continue;
    const { data } = await readGrey(
      sharp(framePath).extract(toRegion(face, size)).resize(FACE_SIZE, FACE_SIZE, { fit: 'fill' }),
    );
    faces.push({
      share,
      frontalness: measureFrontalness(face.landmarks),
      sharpness: measureSharpness(data, FACE_SIZE, FACE_SIZE),
      brightness: meanOf(data) / 255,
    });
  }
  return faces.sort((a, b) => b.share - a.share);
}

/** Whether a frame is too dark, too bright or too even to show anything. */
function isBlank({ brightness, contrast, shadows, highlights }) {
  return (
    contrast < 0.15 || brightness < 0.15 || brightness > 0.9 || shadows > 0.4 || highlights > 0.4
  );
}

/** How well a frame shows its main face, from 0 to 1. */
function scoreFace({ faces: [face] }) {
  return (
    0.35 * Math.min(1, face.share / 0.08) +
    0.35 * face.frontalness +
    0.2 * Math.min(1, face.sharpness / 0.05) +
    0.1 * Math.min(1, face.brightness / 0.35)
  );
}

const best = (frames, score) => frames.reduce((a, b) => (a && score(a) >= score(b) ? a : b), null);

/**
 * The frame to show: `current`, or one of `others` when `current` is blank, or
 * shows no face and another does. These are the rules that were compared; see
 * the top of this file.
 */
function chooseFrame(current, others) {
  const usable = others.filter((frame) => !isBlank(frame));
  if (isBlank(current)) {
    const withFace = usable.filter(({ faces }) => faces.length);
    return best(withFace.length ? withFace : usable, ({ sharpness }) => sharpness) || current;
  }
  if (current.faces.length) return current;
  const withFace = usable.filter(
    ({ faces, sharpness }) =>
      faces[0]?.share >= MIN_NEW_FACE_SHARE && sharpness >= MIN_NEW_SHARPNESS * current.sharpness,
  );
  return best(withFace, scoreFace) || current;
}

/**
 * @param {object} deps
 * @param {(url: string) => string} deps.resolvePath - media URL to absolute path.
 */
function createCardPictures({
  resolvePath,
  picturesDir = mediaMeta.THUMBS_DIR,
  store = sqliteStore,
  sidecar = faceSidecarClient,
  readFrame = grabFrame,
  readDuration = probeDuration,
}) {
  let cache = null;
  // url -> { mtimeMs, size, count } of files that failed, in memory.
  const failures = new Map();

  function load() {
    cache ??= new Map(store.listAll(NAMESPACE).map((row) => [row.url, row]));
    return cache;
  }

  function statOf(file) {
    try {
      const { mtimeMs, size } = fs.statSync(resolvePath(file.url));
      return { mtimeMs, size };
    } catch {
      return null;
    }
  }

  const sameStat = (a, b) => Boolean(a && b) && a.mtimeMs === b.mtimeMs && a.size === b.size;

  function pictureNames() {
    try {
      return new Set(fs.readdirSync(picturesDir));
    } catch {
      return new Set();
    }
  }

  /** Files without a picture first, then videos whose moment is still to be chosen. */
  function pendingFiles(files) {
    const names = pictureNames();
    const missing = [];
    const unchecked = [];
    for (const file of files) {
      const row = load().get(file.url);
      const isMade =
        row?.version === PICTURE_VERSION &&
        names.has(cardFilename(relOf(file.url))) &&
        sameStat(row, statOf(file));
      if (!isMade) missing.push(file);
      else if (!row.checked) unchecked.push(file);
    }
    return { missing, unchecked };
  }

  function status(files) {
    const rows = files.flatMap(({ url }) => load().get(url) ?? []);
    return {
      total: files.length,
      made: rows.length,
      unchecked: rows.filter(({ checked }) => !checked).length,
    };
  }

  function setAside(file) {
    const known = failures.get(file.url);
    return known?.count >= MAX_ATTEMPTS && sameStat(known, statOf(file));
  }

  function noteFailure(file) {
    const st = statOf(file);
    const known = failures.get(file.url);
    failures.set(file.url, { ...st, count: sameStat(known, st) ? known.count + 1 : 1 });
  }

  /** The frame to show and whether faces could be looked for. */
  async function pickFrame(file, tempDir, askFaces) {
    const videoPath = resolvePath(file.url);
    const duration = file.duration ?? (await readDuration(videoPath));
    const currentPath = await readFrame(
      videoPath,
      duration * THUMBNAIL_POSITION,
      path.join(tempDir, 'current.jpg'),
    );
    if (!currentPath) throw new Error('no frame');
    if (!askFaces) return { path: currentPath, checked: false };
    try {
      const measure = async (framePath) => ({
        ...(await measureFrame(framePath)),
        faces: await findFaces(framePath, sidecar),
      });
      const current = await measure(currentPath);
      if (!isBlank(current) && current.faces.length) return { path: currentPath, checked: true };
      const others = [];
      for (const [i, position] of OTHER_POSITIONS.entries()) {
        const framePath = await readFrame(
          videoPath,
          duration * position,
          path.join(tempDir, `other-${i}.jpg`),
          { keyframe: true },
        );
        if (framePath) others.push(await measure(framePath));
      }
      return { path: chooseFrame(current, others).path, checked: true };
    } catch (err) {
      if (!(err instanceof SidecarAway)) throw err;
      return { path: currentPath, checked: false, isAway: true };
    }
  }

  async function makePicture(file, askFaces) {
    const before = statOf(file);
    if (!before) return { skipped: true };
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-card-'));
    fs.mkdirSync(picturesDir, { recursive: true });
    const tempPath = path.join(picturesDir, `.tmp-${crypto.randomUUID()}.jpg`);
    try {
      const picked =
        file.type === 'video'
          ? await pickFrame(file, tempDir, askFaces)
          : { path: resolvePath(file.url), checked: true };
      fs.writeFileSync(tempPath, await renderCard(picked.path));
      // A file that changed or went away meanwhile must not get a picture.
      if (!sameStat(before, statOf(file))) return { skipped: true };
      fs.renameSync(tempPath, path.join(picturesDir, cardFilename(relOf(file.url))));
      const row = {
        version: PICTURE_VERSION,
        url: file.url,
        ...before,
        checked: picked.checked,
      };
      store.set(NAMESPACE, row, file.url);
      load().set(file.url, row);
      return { ok: true, isAway: picked.isAway };
    } catch (err) {
      // sharp's messages can hold the path, and this one is logged.
      return { ok: false, error: err.message.startsWith('ffmpeg: ') ? err.message : 'unreadable' };
    } finally {
      fs.rmSync(tempPath, { force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * One round, one file at a time. It waits while `isBusy` reports other work
   * and ends after `maxMs`; the next round goes on from there.
   */
  async function backfill(
    files,
    {
      enabled = true,
      isBusy = () => false,
      pauseMs = 100,
      maxMs = MAX_ROUND_MS,
      busyCheckMs = BUSY_CHECK_MS,
    } = {},
  ) {
    const counts = { processed: 0, failed: 0, stoppedEarly: false, lastError: undefined };
    if (!enabled) return counts;
    const { missing, unchecked } = pendingFiles(files);
    const endAt = Date.now() + maxMs;
    const isFreeInTime = async () => {
      while (Date.now() < endAt) {
        if (!isBusy()) return true;
        await sleep(busyCheckMs);
      }
      return false;
    };

    // Asked once, when the first video needs it, and then only until it fails.
    let hasFaces;
    for (const [i, file] of [...missing, ...unchecked].entries()) {
      if (setAside(file)) continue;
      if (!(await isFreeInTime())) break;
      if (file.type === 'video') hasFaces ??= (await sidecar.health()).ok;
      // What is left has a picture and only waits for the face service.
      if (i >= missing.length && !hasFaces) break;
      const result = await makePicture(file, hasFaces);
      if (result.isAway) hasFaces = false;
      if (result.ok) {
        counts.processed++;
        failures.delete(file.url);
      } else if (!result.skipped) {
        counts.failed++;
        counts.lastError = result.error;
        noteFailure(file);
      }
      if (pauseMs) await sleep(pauseMs);
    }
    return counts;
  }

  /** Drops the rows and pictures of files that no longer exist. Returns how many went. */
  function prune(files) {
    const present = new Set(files.map(({ url }) => url));
    const gone = [...load().keys()].filter((url) => !present.has(url));
    for (const url of gone) {
      fs.rmSync(path.join(picturesDir, cardFilename(relOf(url))), { force: true });
      store.remove(NAMESPACE, url);
      load().delete(url);
    }
    return gone.length;
  }

  return { hasRows: () => load().size > 0, status, backfill, prune };
}

// How clipIndex.runBackfillRound should word this index's log lines.
const CARD_ROUND_OPTIONS = {
  label: 'card pictures',
  verb: 'made',
  coverage: ({ made, total, unchecked }) =>
    `${made}/${total} files have one${unchecked ? `, ${unchecked} wait for the face service` : ''}`,
};

module.exports = {
  createCardPictures,
  cardFilename,
  cardPictureUrl,
  cardPictureRatio,
  chooseFrame,
  CARD_ROUND_OPTIONS,
  NAMESPACE,
};
