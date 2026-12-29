'use strict';

// Picks a small set of good, distinct photos out of one video. Unlike
// faceIndexer's frame sampling, which only needs a few frames to tell who is
// in a video, this looks closely at many moments and keeps the best ones.
//
// It looks for people, not faces: a back view or a covered face can be a good
// photo. Shots are grouped into looks (front, back, close-up...) and compared
// only within their own look, so a portrait never pushes out a back view.
//
// The number of moments is capped, and each one is read by seeking to it, so a
// long recording costs about the same as a short one.
//
// Reading a moment closely is the expensive part. When only a few photos are
// wanted, one keyframe of each moment decides which ones are worth that.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const sharp = require('sharp');
const { hashImageFile } = require('./dedupScanner');
const { computeFaceQualityScore } = require('./faceIndexer');
const { createPhotoSidecar } = require('./photoSidecar');
const { bitCount } = require('./similarShotGroups');

const MAX_DEFAULT_COUNT = 20;
const MIN_DEFAULT_COUNT = 4;
const MAX_CANDIDATES = 120;
// Neighbouring frames differ a lot in motion blur, so each moment is a short
// burst from which only the sharpest frame goes on. Short videos get shorter
// bursts, so quick turns still give several moments.
const MAX_BURST_SECONDS = 1;
const MIN_BURST_SECONDS = 0.5;
const BURST_FRAMES = 8;
// Moments read closely for each photo wanted, after a look at the keyframes. A
// keyframe cannot tell how sharp the frames around it are, so several compete.
const CLOSE_LOOKS_PER_PHOTO = 5;
// The keyframes must offer a real choice, or every moment is read closely.
const MIN_KEYFRAMES_PER_CLOSE_LOOK = 2;
const SHARPNESS_WIDTH = 480;
const FACE_SIZE = 112;
// Bits of the 64-bit dHash. It compares neighbouring pixels, so webcam
// auto-exposure alone does not make two shots look different.
const MIN_HASH_DISTANCE = 10;
// Average CLIP similarity of the person at which two groups are one look. In a
// dance clip, front views averaged 0.89 with each other and 0.83 with back views.
const LOOK_SIMILARITY = 0.86;
// A look's shots share pose and clothes, so their sharpness is comparable; one
// this far below the look's median is motion blur.
const MIN_RELATIVE_SHARPNESS = 0.5;
const MIN_PERSON_CONFIDENCE = 0.4;
const FFMPEG_TIMEOUT_MS = 60_000;
// Photos can wait; live recordings and the web app on the same machine cannot.
const FFMPEG_PRIORITY = os.constants.priority.PRIORITY_BELOW_NORMAL;

/** One photo per two seconds: more from a short clip would mostly be repeats. */
function defaultCount(duration) {
  return Math.min(MAX_DEFAULT_COUNT, Math.max(MIN_DEFAULT_COUNT, Math.ceil(duration / 2)));
}

// Marks an error as the video's own fault, rather than that of the sidecar or
// this machine.
function unreadable(message) {
  return Object.assign(new Error(message), { unreadable: true });
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: FFMPEG_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const detail = String(stderr || err.message)
        .trim()
        .split('\n')
        .pop();
      const message = `${command} failed: ${detail}`;
      // A text code means that the command did not run, such as ENOENT.
      reject(typeof err.code === 'string' ? new Error(message) : unreadable(message));
    });
    try {
      os.setPriority(child.pid, FFMPEG_PRIORITY);
    } catch {
      // It never started or has already finished; the callback reports which.
    }
  });
}

/**
 * Fine detail relative to contrast, so exposure cancels out. Horizontal and
 * vertical detail are measured apart and the weaker one counts: motion smears
 * one direction but leaves crisp streaks in the other.
 */
function measureSharpness(gray, width, height) {
  let sum = 0;
  let sumSquares = 0;
  let horizontal = 0;
  let vertical = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const value = gray[i];
      sum += value;
      sumSquares += value * value;
      horizontal += (gray[i - 1] + gray[i + 1] - 2 * value) ** 2;
      vertical += (gray[i - width] + gray[i + width] - 2 * value) ** 2;
      count++;
    }
  }
  if (!count) return 0;
  const variance = sumSquares / count - (sum / count) ** 2;
  if (variance <= 0) return 0;
  return Math.min(horizontal, vertical) / count / variance;
}

/**
 * 1 when the nose sits midway between the eyes, 0 in profile. Measured along
 * the line through the eyes, so a tilted head is not mistaken for a turned one.
 * Landmarks are the sidecar's [eye, eye, nose, mouth, mouth].
 */
function measureFrontalness(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length < 3) return 0;
  const [[ax, ay], [bx, by], [nx, ny]] = landmarks;
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  if (!lengthSquared) return 0;
  const position = ((nx - ax) * dx + (ny - ay) * dy) / lengthSquared;
  return Math.max(0, 1 - Math.abs(position - 0.5) * 2);
}

function hashDistance(a, b) {
  return (
    bitCount(parseInt(a.slice(0, 8), 16) ^ parseInt(b.slice(0, 8), 16)) +
    bitCount(parseInt(a.slice(8), 16) ^ parseInt(b.slice(8), 16))
  );
}

/**
 * Average-linkage clustering by embedding, largest group first. Embeddings are
 * L2-normalised, so a dot product is their cosine similarity.
 */
function groupLooks(shots, minSimilarity = LOOK_SIMILARITY) {
  const looks = shots.map((shot) => [shot]);
  const similarity = shots.map((a) =>
    shots.map((b) => a.embedding.reduce((sum, value, i) => sum + value * b.embedding[i], 0)),
  );
  while (looks.length > 1) {
    let best = -Infinity;
    let into;
    let from;
    for (let i = 0; i < looks.length; i++) {
      for (let j = i + 1; j < looks.length; j++) {
        if (similarity[i][j] > best) [best, into, from] = [similarity[i][j], i, j];
      }
    }
    if (best < minSimilarity) break;
    const a = looks[into].length;
    const b = looks[from].length;
    for (let k = 0; k < looks.length; k++) {
      const merged = (similarity[into][k] * a + similarity[from][k] * b) / (a + b);
      similarity[into][k] = merged;
      similarity[k][into] = merged;
    }
    looks[into].push(...looks[from]);
    looks.splice(from, 1);
    similarity.splice(from, 1);
    for (const row of similarity) row.splice(from, 1);
  }
  return looks.sort((a, b) => b.length - a.length);
}

function medianOf(values) {
  return [...values].sort((a, b) => a - b)[values.length >> 1];
}

/** One look's shots, best first, without the ones spoiled by motion blur. */
function scoreLook(look) {
  const bodies = look.map((shot) => shot.sharpness);
  const faces = look.flatMap(({ face }) => (face ? [face.sharpness] : []));
  const isClear = (value, values) => value >= medianOf(values) * MIN_RELATIVE_SHARPNESS;
  for (const shot of look) {
    const { face } = shot;
    shot.score = rank(shot.sharpness, bodies) * 0.5;
    if (face)
      shot.score += rank(face.sharpness, faces) * 0.2 + face.frontalness * 0.2 + face.quality * 0.1;
  }
  return look
    .filter(
      ({ sharpness, face }) =>
        isClear(sharpness, bodies) && (!face || isClear(face.sharpness, faces)),
    )
    .sort((a, b) => b.score - a.score);
}

/** The looks among `shots`, longest-held first, each with its best shots first. */
function rankLooks(shots) {
  return groupLooks(shots)
    .map(scoreLook)
    .sort((a, b) => b.length - a.length);
}

/**
 * Takes one photo from each look in turn, in the order given, skipping
 * near-copies of a pick from the same look. Returned in video order.
 */
function selectPhotos(looks, { count, minDistance = MIN_HASH_DISTANCE }) {
  const queues = looks.map((look) => ({ waiting: [...look], picked: [] }));
  const picks = [];
  let progressed = true;
  while (progressed && picks.length < count) {
    progressed = false;
    for (const { waiting, picked } of queues) {
      if (picks.length >= count) break;
      const next = waiting.findIndex((shot) =>
        picked.every((pick) => hashDistance(pick.hash, shot.hash) >= minDistance),
      );
      if (next === -1) continue;
      const [shot] = waiting.splice(next, 1);
      picked.push(shot);
      picks.push(shot);
      progressed = true;
    }
  }
  return picks.sort((a, b) => a.sec - b.sec);
}

async function readSharpness(image) {
  const { data, info } = await image.greyscale().raw().toBuffer({ resolveWithObject: true });
  return measureSharpness(data, info.width, info.height);
}

async function probeDuration(videoPath) {
  const stdout = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    videoPath,
  ]);
  const duration = Number.parseFloat(stdout);
  if (!(duration > 0)) throw unreadable('ffprobe failed: no duration');
  return duration;
}

/** Saves frames from `startSec` on as `<prefix><number>.jpg` and returns their names. */
async function readFrames(videoPath, startSec, tempDir, prefix, { input = [], output }) {
  await run('ffmpeg', [
    '-v',
    'error',
    '-nostdin',
    // More threads finish a moment sooner but use more CPU time in total.
    '-threads',
    '1',
    ...input,
    '-ss',
    String(startSec),
    '-i',
    videoPath,
    '-map',
    '0:v:0',
    ...output,
    '-threads',
    '1',
    '-q:v',
    '2',
    path.join(tempDir, `${prefix}%03d.jpg`),
  ]);
  return fs
    .readdirSync(tempDir)
    .filter((name) => name.startsWith(prefix))
    .sort();
}

/** The frames of one short burst; empty past the end of the video stream. */
async function readBurst(videoPath, startSec, seconds, tempDir, index) {
  const fps = BURST_FRAMES / seconds;
  const names = await readFrames(videoPath, startSec, tempDir, `burst-${index}-`, {
    output: ['-t', String(seconds), '-vf', `fps=${fps}`],
  });
  return names.map((name, i) => ({ path: path.join(tempDir, name), sec: startSec + i / fps }));
}

/** The first keyframe from `startSec` on, or null when none is left. */
async function readKeyframe(videoPath, startSec, tempDir, index) {
  const prefix = `key-${index}-`;
  // The file is named by its time after startSec, in milliseconds.
  const [name] = await readFrames(videoPath, startSec, tempDir, prefix, {
    input: ['-skip_frame', 'nokey'],
    output: [
      ...['-frames:v', '1', '-vf', 'settb=1/1000', '-enc_time_base', '1:1000'],
      ...['-fps_mode', 'passthrough', '-frame_pts', '1'],
    ],
  });
  if (!name) return null;
  const sec = startSec + Number.parseInt(name.slice(prefix.length), 10) / 1000;
  return { path: path.join(tempDir, name), sec };
}

/** A sidecar box as a sharp extract region, clamped to the image. */
function toRegion(box, { width, height }) {
  const left = Math.min(width - 1, Math.max(0, Math.round(box.x)));
  const top = Math.min(height - 1, Math.max(0, Math.round(box.y)));
  return {
    left,
    top,
    width: Math.max(1, Math.min(width - left, Math.round(box.w))),
    height: Math.max(1, Math.min(height - top, Math.round(box.h))),
  };
}

function largest(boxes) {
  return boxes.reduce((a, b) => (a && a.w * a.h >= b.w * b.h ? a : b), null);
}

async function findPerson(file, sidecar) {
  const result = await sidecar.detectObjects(fs.readFileSync(file), {
    minConfidence: MIN_PERSON_CONFIDENCE,
  });
  if (!result.ok) throw new Error(`person detection failed: ${result.error}`);
  return largest(result.objects.filter(({ object }) => object === 'person'));
}

async function measureFace(file, sidecar) {
  const result = await sidecar.detectFaces(file, { embed: false });
  if (!result.ok) throw new Error(`face detection failed: ${result.error}`);
  // The client drops landmarks from its parsed faces, so read the raw reply.
  const face = largest(result.body?.faces || []);
  if (!face) return null;
  const region = toRegion(face, await sharp(file).metadata());
  return {
    // One size for every face, so a close-up and a distant face compare fairly.
    sharpness: await readSharpness(
      sharp(file).extract(region).resize(FACE_SIZE, FACE_SIZE, { fit: 'fill' }),
    ),
    frontalness: measureFrontalness(face.landmarks),
    quality: computeFaceQualityScore(face),
  };
}

/** The sharpest of one moment's frames with everything needed to compare it, or null. */
async function readShot(frames, sidecar) {
  if (!frames.length) return null;
  const middle = frames[frames.length >> 1];
  const size = await sharp(middle.path).metadata();
  const person = await findPerson(middle.path, sidecar);
  // Judge blur on the person: a still background is sharp in every frame.
  const region = toRegion(person || { x: 0, y: 0, w: size.width, h: size.height }, size);
  for (const frame of frames) {
    frame.sharpness = await readSharpness(
      sharp(frame.path)
        .extract(region)
        .resize({ width: SHARPNESS_WIDTH, withoutEnlargement: true }),
    );
  }
  const shot = frames.reduce((a, b) => (b.sharpness > a.sharpness ? b : a));
  for (const frame of frames) if (frame !== shot) fs.rmSync(frame.path);

  shot.hasPerson = Boolean(person);
  shot.hash = await hashImageFile(shot.path);
  if (!shot.hash) throw new Error(`Could not read the frame at ${shot.sec}s`);
  shot.face = await measureFace(shot.path, sidecar);
  const embedded = await sidecar.embedImage(
    await sharp(shot.path).extract(region).jpeg().toBuffer(),
  );
  if (!embedded.ok) throw new Error(`image comparison failed: ${embedded.error}`);
  shot.embedding = embedded.embedding;
  return shot;
}

/** Share of `values` that are lower: raw sharpness has no fixed scale across videos. */
function rank(value, values) {
  return values.filter((other) => other < value).length / Math.max(1, values.length - 1);
}

/** One keyframe per moment. Fewer when keyframes are further apart than moments. */
async function readKeyframes(videoPath, starts, tempDir, signal) {
  const keyframes = [];
  for (const [i, start] of starts.entries()) {
    signal?.throwIfAborted();
    if (keyframes.length && start <= keyframes.at(-1).sec) continue;
    try {
      const keyframe = await readKeyframe(videoPath, start, tempDir, i);
      if (keyframe) keyframes.push(keyframe);
    } catch {
      // Newer ffmpeg versions fail where no keyframe is left. With too few of
      // them, every moment is read closely, which reports a real problem.
    }
  }
  return keyframes;
}

/** The `size` most promising shots: distinct ones first, then the next best. */
function shortlistShots(looks, size) {
  const distinct = selectPhotos(looks, { count: size });
  const rest = looks.map((look) => look.filter((shot) => !distinct.includes(shot)));
  return [...distinct, ...selectPhotos(rest, { count: size - distinct.length, minDistance: 0 })];
}

/** Scenery is only worth keeping when nobody appears in the whole video. */
function preferPeople(shots) {
  const withPerson = shots.filter((shot) => shot.hasPerson);
  return withPerson.length ? withPerson : shots;
}

/**
 * Saves up to `count` photos from a video into `outDir`, which must be missing
 * or empty. Returns fewer when the video has fewer distinct shots. An error with
 * `unreadable` set means that the video itself could not be read.
 */
async function pickPhotos(
  videoPath,
  outDir,
  { count, minDistance, sidecar = createPhotoSidecar(), signal, onProgress } = {},
) {
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length)
    throw new Error(`Output folder is not empty: ${outDir}`);

  const duration = await probeDuration(videoPath);
  const wanted = count ?? defaultCount(duration);
  const total = Math.min(MAX_CANDIDATES, Math.max(1, Math.floor(duration / MIN_BURST_SECONDS)));
  const step = duration / total;
  const burst = Math.min(MAX_BURST_SECONDS, step);
  const starts = Array.from({ length: total }, (_, i) => i * step);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-photos-'));
  try {
    const progress = { done: 0, total };
    const readShots = async (moments, readMoment) => {
      const shots = [];
      for (const [i, moment] of moments.entries()) {
        signal?.throwIfAborted();
        const shot = await readShot(await readMoment(moment, i), sidecar);
        if (shot) shots.push(shot);
        progress.done++;
        onProgress?.({ ...progress });
      }
      return shots;
    };
    const readClosely = (sec, i) => readBurst(videoPath, sec, burst, tempDir, i);

    const closeLooks = wanted * CLOSE_LOOKS_PER_PHOTO;
    const minKeyframes = closeLooks * MIN_KEYFRAMES_PER_CLOSE_LOOK;
    const keyframes =
      total >= minKeyframes ? await readKeyframes(videoPath, starts, tempDir, signal) : [];
    const scanned = keyframes.length >= minKeyframes;
    if (scanned) progress.total = keyframes.length + closeLooks;

    const candidates = scanned
      ? await readShots(keyframes, (keyframe) => [keyframe])
      : await readShots(starts, readClosely);
    if (!candidates.length) throw unreadable('No frames could be read from the video');

    let looks = rankLooks(preferPeople(candidates));
    looks.forEach((look, i) => look.forEach((shot) => (shot.look = i + 1)));
    if (scanned) {
      const shortlist = shortlistShots(looks, closeLooks);
      progress.total = keyframes.length + shortlist.length;
      const closeShots = await readShots(shortlist, async (keyframe, i) => {
        // Just past the keyframe: a start before it would decode from the one before.
        const frames = await readClosely(keyframe.sec + 0.001, i);
        return frames.map((frame) => ({ ...frame, look: keyframe.look, keyframe }));
      });
      // The sharpest frame may have lost the face that made the moment promising.
      const shots = closeShots.map((shot) =>
        shot.keyframe.face && !shot.face ? shot.keyframe : shot,
      );
      // The keyframes show how long each look was held, so their order stays.
      const people = preferPeople(shots);
      looks = looks.map((_, i) => scoreLook(people.filter(({ look }) => look === i + 1)));
    }
    const picks = selectPhotos(looks, { count: wanted, minDistance });
    fs.mkdirSync(outDir, { recursive: true });
    const photos = picks.map((pick, i) => {
      const name = `photo-${String(i + 1).padStart(3, '0')}-${pick.sec.toFixed(2)}s.jpg`;
      const file = path.join(outDir, name);
      fs.copyFileSync(pick.path, file);
      return {
        path: file,
        sec: pick.sec,
        look: pick.look,
        score: pick.score,
        hasFace: Boolean(pick.face),
      };
    });
    return {
      duration,
      candidates: candidates.length,
      withPerson: candidates.filter((shot) => shot.hasPerson).length,
      looks: looks.length,
      photos,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports = {
  pickPhotos,
  defaultCount,
  groupLooks,
  scoreLook,
  rankLooks,
  shortlistShots,
  selectPhotos,
  measureSharpness,
  measureFrontalness,
  hashDistance,
  toRegion,
  FACE_SIZE,
};
