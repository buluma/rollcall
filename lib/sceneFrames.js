'use strict';

// Finds a few pictures in a long video that its thumbnail does not show, each
// with its time, so smart search can look at more than one moment (RC-163).
//
// It compares keyframes instead of detecting cuts: those decode about 13 times
// cheaper than every frame, and a cut only matters here when it leads to a
// different picture. A scene between two keyframes is missed.
//
// Frames are piped from ffmpeg and stay in memory. They must never be written
// to disk, where they would outlive a deleted or locked file.

const os = require('os');
const { execFile } = require('child_process');
const sharp = require('sharp');
const { THUMB_SIZE } = require('./thumbnailer');

// Shorter videos rarely hold a picture unlike their thumbnail: 70% of 355
// clips of up to 64 s had none.
const MIN_DURATION_SECONDS = 60;
const LONG_DURATION_SECONDS = 600;
const MAX_FRAMES = 8;
const MAX_FRAMES_LONG = 12;
// Where thumbnailer.js takes a video's thumbnail.
const THUMBNAIL_POSITION = 0.1;
// Each keyframe is compared as a tiny RGB picture, its "look".
const LOOK_SIZE = 32;
const LOOK_BYTES = LOOK_SIZE * LOOK_SIZE * 3;
// Average difference per color value, 0 to 1, below which two looks are the same picture.
const MIN_LOOK_DISTANCE = 0.08;
// CLIP similarity from which two pictures count as the same scene. 96% of pairs
// of thumbnails from different videos are below it.
const MAX_SCENE_SIMILARITY = 0.85;
// Some files store every frame as a keyframe. This bounds the memory they take.
const MAX_LOOKS = 2000;
const SCAN_TIMEOUT_MS = 5 * 60_000;
const FRAME_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const FFMPEG_PRIORITY = os.constants.priority.PRIORITY_LOW;

/** How many extra pictures a video of this length may have. */
function sceneLimit(duration) {
  if (!(duration > MIN_DURATION_SECONDS)) return 0;
  return duration > LONG_DURATION_SECONDS ? MAX_FRAMES_LONG : MAX_FRAMES;
}

function runFfmpeg(args, { signal, timeout }) {
  return new Promise((resolve, reject) => {
    const options = { signal, timeout, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'buffer' };
    const child = execFile('ffmpeg', ['-nostdin', ...args], options, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout, stderr: stderr.toString() });
      if (err.name === 'AbortError') return reject(err);
      // ffmpeg's own message holds the file name, which callers may log.
      const reason = err.killed ? 'timed out' : typeof err.code === 'number' ? 'failed' : err.code;
      reject(new Error(`ffmpeg: ${reason}`));
    });
    try {
      os.setPriority(child.pid, FFMPEG_PRIORITY);
    } catch {
      // It never started or has already finished; the callback reports which.
    }
  });
}

/** The time and look of every keyframe, or of an even share of very many. */
async function readKeyframeLooks(videoPath, duration, signal) {
  const gap = duration / MAX_LOOKS;
  const { stdout, stderr } = await runFfmpeg(
    [
      // showinfo reports the times at this level.
      ...['-hide_banner', '-nostats', '-loglevel', 'info', '-threads', '1'],
      // Not `-discard nokey`: it skips reading the other frames, but then guesses the
      // times, and a keyframe could be off by most of a second.
      ...['-skip_frame', 'nokey', '-i', videoPath],
      ...['-map', '0:v:0', '-vf'],
      `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${gap})',` +
        `scale=${LOOK_SIZE}:${LOOK_SIZE}:flags=area,format=rgb24,showinfo`,
      ...['-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', '-'],
    ],
    { signal, timeout: SCAN_TIMEOUT_MS },
  );
  const times = [...stderr.matchAll(/ pts_time:\s*(-?[\d.]+)/g)].map((match) => Number(match[1]));
  if (stdout.length !== times.length * LOOK_BYTES) throw new Error('ffmpeg: unexpected output');
  return times.map((t, i) => ({
    t: Math.max(0, t),
    look: stdout.subarray(i * LOOK_BYTES, (i + 1) * LOOK_BYTES),
  }));
}

function lookDistance(a, b) {
  let sum = 0;
  for (let i = 0; i < LOOK_BYTES; i++) sum += Math.abs(a[i] - b[i]);
  return sum / LOOK_BYTES / 255;
}

/**
 * Up to `limit` moments that look unlike the one nearest `startAt` and unlike
 * each other, the least similar first.
 */
function chooseDistinct(looks, { startAt, limit }) {
  if (!looks.length) return [];
  let last = looks.reduce((a, b) => (Math.abs(b.t - startAt) < Math.abs(a.t - startAt) ? b : a));
  const distances = looks.map(() => Infinity);
  const chosen = [];
  while (chosen.length < limit) {
    looks.forEach(({ look }, i) => {
      distances[i] = Math.min(distances[i], lookDistance(look, last.look));
    });
    const next = distances.reduce(
      (best, distance, i) => (distance > distances[best] ? i : best),
      0,
    );
    if (distances[next] < MIN_LOOK_DISTANCE) break;
    last = looks[next];
    chosen.push(last);
  }
  return chosen;
}

/** One frame, cropped the way thumbnailer.js crops a thumbnail, as a JPEG. */
async function readSceneFrame(videoPath, seconds, { signal, keyframe = false } = {}) {
  // A hair early, because the keyframe's own time was rounded. Decoding only
  // keyframes keeps that from starting at the one before.
  const start = keyframe ? Math.max(0, seconds - 0.001) : seconds;
  const { stdout } = await runFfmpeg(
    [
      ...['-loglevel', 'error', '-threads', '1', ...(keyframe ? ['-skip_frame', 'nokey'] : [])],
      ...['-ss', start.toFixed(6), '-i', videoPath, '-map', '0:v:0', '-frames:v', '1'],
      ...['-threads', '1', '-c:v', 'mjpeg', '-q:v', '2', '-f', 'image2pipe', '-'],
    ],
    { signal, timeout: FRAME_TIMEOUT_MS },
  );
  if (!stdout.length) throw new Error('ffmpeg: no frame');
  return sharp(stdout)
    .resize(THUMB_SIZE, THUMB_SIZE, { fit: 'cover' })
    .jpeg({ quality: 80 })
    .toBuffer();
}

function readLook(image) {
  return sharp(image).resize(LOOK_SIZE, LOOK_SIZE, { fit: 'fill' }).raw().toBuffer();
}

async function pickEvenlySpaced(videoPath, { duration, limit, signal }) {
  const readAt = async (t) => {
    const image = await readSceneFrame(videoPath, t, { signal });
    return { t, image, look: await readLook(image) };
  };
  const startAt = duration * THUMBNAIL_POSITION;
  const frames = [await readAt(startAt)];
  for (let i = 0; i < limit; i++) frames.push(await readAt((duration * (i + 0.5)) / limit));
  return chooseDistinct(frames, { startAt, limit });
}

/**
 * Up to `limit` pictures the thumbnail does not show, as [{t, image}] in video
 * order. Empty when the video always looks the same. Throws when ffmpeg fails,
 * so a broken file is never mistaken for a static one.
 */
async function pickSceneFrames(videoPath, { duration, limit = sceneLimit(duration), signal }) {
  if (!limit) return [];
  const looks = await readKeyframeLooks(videoPath, duration, signal);
  let chosen;
  if (looks.length < limit / 2) {
    chosen = await pickEvenlySpaced(videoPath, { duration, limit, signal });
  } else {
    chosen = chooseDistinct(looks, { startAt: duration * THUMBNAIL_POSITION, limit });
    for (const frame of chosen)
      frame.image = await readSceneFrame(videoPath, frame.t, { signal, keyframe: true });
  }
  return chosen.map(({ t, image }) => ({ t, image })).sort((a, b) => a.t - b.t);
}

/**
 * The frames whose CLIP `vector` shows a scene that neither the thumbnail nor
 * an earlier kept frame shows. Vectors are L2-normalised.
 */
function dropRepeats(frames, thumbnailVector) {
  const kept = [];
  for (const frame of frames) {
    const isRepeat = [thumbnailVector, ...kept.map(({ vector }) => vector)].some(
      (vector) =>
        vector.reduce((sum, value, i) => sum + value * frame.vector[i], 0) >= MAX_SCENE_SIMILARITY,
    );
    if (!isRepeat) kept.push(frame);
  }
  return kept;
}

module.exports = {
  LOOK_BYTES,
  MAX_SCENE_SIMILARITY,
  THUMBNAIL_POSITION,
  sceneLimit,
  chooseDistinct,
  dropRepeats,
  readSceneFrame,
  pickSceneFrames,
};
