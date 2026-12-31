'use strict';

// Scores how good one library image is, part by part: sharpness, exposure,
// noise, composition and faces. Each part comes with what was measured, so a
// score can be explained. There is no overall score: how much each part matters
// is for the caller to decide.
//
// photoSetPicker ranks sharpness within one look, since its raw value depends
// on the picture's size and content. Library photos have no look to rank in and
// come in all sizes, so here scale is dealt with in two ways:
// - Everything is measured with the longer side at WORKING_SIZE, as if all
//   photos were viewed equally large. Small photos are enlarged: detail they
//   lack counts against them, as it would on screen.
// - Sharpness is scored by ratio. Half the detail costs the same number of
//   points in any scene, so photos of one scene compare well. Between different
//   scenes the score still partly reflects how detailed each scene is.

const fs = require('fs');
const sharp = require('sharp');
const { computeFaceQualityScore } = require('./faceIndexer');
const faceSidecar = require('./faceSidecarClient');
const { FACE_SIZE, measureFrontalness, measureSharpness, toRegion } = require('./photoSetPicker');

// Scores can be stored and reused. Raise this whenever a picture would score
// differently than before, also through photoSetPicker's measurements or
// computeFaceQualityScore(), or when what is returned changes.
const SCORING_VERSION = 1;
const WORKING_SIZE = 1024;
// measureSharpness() values that score 0 and 1. Finely detailed photos reach
// 0.3; past the maximum they could not be told apart.
const MIN_DETAIL = 1e-5;
const MAX_DETAIL = 1;
// Average brightness, of 1, that counts as well exposed.
const GOOD_BRIGHTNESS = [0.3, 0.7];
// Grey levels, of 255, beyond which nothing can be told apart any more.
const LOST_SHADOW = 5;
const LOST_HIGHLIGHT = 250;
// Noise, as a standard deviation in grey levels, that scores 0.
const MAX_NOISE = 20;
const NOISE_BLOCK = 16;
// Share of the blocks, plainest first, that is taken to show only noise.
const PLAIN_BLOCKS = 0.25;
// Noise varies between blocks and the plainest show less than average, so this
// many times theirs is discounted.
const NOISE_MARGIN = 1.5;
const COMPOSITION_SIZE = 128;
// Where a subject sits well, along each side: a third in, or the middle.
const GOOD_POSITIONS = [1 / 3, 1 / 2, 2 / 3];
// Room between a face and the picture's edge that is enough, in face sizes.
const ENOUGH_ROOM = 0.1;

const clamp = (value) => Math.min(1, Math.max(0, value));

async function toGrey(image) {
  const { data, info } = await image.greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

function meanOf(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

const resizeGrey = ({ data, width, height }, size, region) => {
  const image = sharp(data, { raw: { width, height, channels: 1 } });
  return toGrey((region ? image.extract(region) : image).resize(size));
};

const fitTo = (size) => ({ width: size, height: size, fit: 'inside' });

/** Over the pixels measureSharpness() looks at, which leaves out the border. */
function varianceOf({ data, width, height }) {
  let sum = 0;
  let sumSquares = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const value = data[y * width + x];
      sum += value;
      sumSquares += value * value;
      count++;
    }
  }
  return count ? sumSquares / count - (sum / count) ** 2 : 0;
}

/** Fine detail in squared grey levels: sharpness, but not relative to contrast. */
function measureDetail(grey) {
  return measureSharpness(grey.data, grey.width, grey.height) * varianceOf(grey);
}

/**
 * The detail that noise alone adds: what the plainest parts of the picture
 * show. Needs some plain area; an even texture all over looks like noise.
 */
function measureNoise({ data, width, height }) {
  const blocks = [];
  for (let top = 0; top + NOISE_BLOCK <= height; top += NOISE_BLOCK) {
    for (let left = 0; left + NOISE_BLOCK <= width; left += NOISE_BLOCK) {
      const block = new Uint8Array(NOISE_BLOCK ** 2);
      for (let y = 0; y < NOISE_BLOCK; y++) {
        const start = (top + y) * width + left;
        block.set(data.subarray(start, start + NOISE_BLOCK), y * NOISE_BLOCK);
      }
      blocks.push({
        brightness: meanOf(block),
        detail: measureDetail({ data: block, width: NOISE_BLOCK, height: NOISE_BLOCK }),
      });
    }
  }
  // Noise is cut off near black and white, so those blocks look too clean.
  const readable = blocks.filter(({ brightness }) => brightness >= 16 && brightness <= 239);
  const levels = (readable.length ? readable : blocks).map(({ detail }) => detail);
  levels.sort((a, b) => a - b);
  return levels[Math.floor(levels.length * PLAIN_BLOCKS)] ?? 0;
}

/**
 * measureSharpness() without what noise adds to it, which would otherwise make
 * a grainy photo look sharper than a clean one.
 */
function scoreSharpness(grey) {
  const variance = varianceOf(grey);
  const real = measureDetail(grey) - measureNoise(grey) * NOISE_MARGIN;
  const detail = variance > 0 ? Math.max(0, real / variance) : 0;
  const score = detail
    ? clamp(Math.log(detail / MIN_DETAIL) / Math.log(MAX_DETAIL / MIN_DETAIL))
    : 0;
  return { score, detail };
}

function scoreExposure({ data }) {
  let shadows = 0;
  let highlights = 0;
  for (const value of data) {
    if (value <= LOST_SHADOW) shadows++;
    else if (value >= LOST_HIGHLIGHT) highlights++;
  }
  const brightness = meanOf(data) / 255;
  const shadowsLost = shadows / data.length;
  const highlightsLost = highlights / data.length;
  const [low, high] = GOOD_BRIGHTNESS;
  const balance = clamp(Math.min(brightness / low, (1 - brightness) / (1 - high)));
  return {
    score: balance * (1 - shadowsLost - highlightsLost),
    brightness,
    shadowsLost,
    highlightsLost,
  };
}

function scoreNoise(grey) {
  // Noise of variance v gives 6v of detail, by the [1, -2, 1] filter used there.
  const level = Math.sqrt(measureNoise(grey) / 6);
  return { score: clamp(1 - level / MAX_NOISE), level };
}

/** 1 for a point (as shares of the sides) at a good position, 0 in a corner. */
function scorePlacement(x, y) {
  const offset = (value) => Math.min(...GOOD_POSITIONS.map((good) => Math.abs(value - good)));
  return clamp(1 - Math.hypot(offset(x), offset(y)) / Math.hypot(1 / 3, 1 / 3));
}

/** The middle of all visible detail, or null for a flat picture. */
async function findDetail(grey) {
  // Small enough that noise averages out.
  const { data, width, height } = await resizeGrey(grey, fitTo(COMPOSITION_SIZE));
  let total = 0;
  let sumX = 0;
  let sumY = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const detail = (data[i + 1] - data[i - 1]) ** 2 + (data[i + width] - data[i - width]) ** 2;
      total += detail;
      sumX += detail * (x + 0.5);
      sumY += detail * (y + 0.5);
    }
  }
  return total ? { x: sumX / total / width, y: sumY / total / height } : null;
}

/** The mean of `measure(box)`, in which larger boxes count for more. */
function meanByArea(boxes, measure) {
  const area = boxes.reduce((sum, { w, h }) => sum + w * h, 0);
  return boxes.reduce((sum, box) => sum + measure(box) * box.w * box.h, 0) / area;
}

/** 0 for a face cut off at the picture's edge, up to 1 for enough room around it. */
function measureClearance({ x, y, w, h }, { width, height }) {
  const room = Math.min(x / w, (width - x - w) / w, y / h, (height - y - h) / h);
  return clamp(room / ENOUGH_ROOM);
}

/** Where the subject sits: the faces, or without any, the detail. */
async function scoreComposition(grey, boxes) {
  const { width, height } = grey;
  if (!boxes.length) {
    const centre = await findDetail(grey);
    if (!centre) return { score: 0, subject: 'none', placement: null, clearance: null };
    const placement = scorePlacement(centre.x, centre.y);
    return { score: placement, subject: 'detail', placement, clearance: null };
  }
  const placement = scorePlacement(
    meanByArea(boxes, ({ x, w }) => x + w / 2) / width,
    meanByArea(boxes, ({ y, h }) => y + h / 2) / height,
  );
  const clearance = meanByArea(boxes, (box) => measureClearance(box, grey));
  // Good placement cannot make up for a face that is cut off.
  return { score: placement * clearance, subject: 'faces', placement, clearance };
}

/** The faces in a file, largest first, with boxes in `grey`'s pixels. */
async function findFaces(file, grey, originalWidth, sidecar) {
  const result = await sidecar.detectFaces(file, { embed: false });
  if (!result.ok) throw new Error(`face detection failed: ${result.error}`);
  // The client drops faces without embeddings, so read the raw reply.
  if (!Array.isArray(result.body?.faces)) throw new Error('face detection failed: invalid answer');
  const scale = grey.width / originalWidth;
  return result.body.faces
    .filter(({ w, h }) => w > 0 && h > 0)
    .map((face) => ({
      ...face,
      x: face.x * scale,
      y: face.y * scale,
      w: face.w * scale,
      h: face.h * scale,
    }))
    .sort((a, b) => b.w * b.h - a.w * a.h);
}

/** Weighs sharpness, frontalness and quality 2:2:1, as the photo picker does. */
async function scoreFaces(grey, boxes) {
  if (!boxes.length) return { present: false, score: null, faces: [] };
  const faces = [];
  for (const box of boxes) {
    const crop = await resizeGrey(
      grey,
      { width: FACE_SIZE, height: FACE_SIZE, fit: 'fill' },
      toRegion(box, grey),
    );
    const sharpness = scoreSharpness(crop).score;
    const frontalness = measureFrontalness(box.landmarks);
    const quality = computeFaceQualityScore(box);
    faces.push({
      share: (box.w * box.h) / (grey.width * grey.height),
      score: sharpness * 0.4 + frontalness * 0.4 + quality * 0.2,
      sharpness,
      frontalness,
      quality,
      clearance: measureClearance(box, grey),
    });
  }
  const score = meanByArea(boxes, (box) => faces[boxes.indexOf(box)].score);
  return { present: true, score, faces };
}

/**
 * Scores one image, each part from 0 (bad) to 1 (good). The same bytes give the
 * same result; the file is only read. Throws when the file is not a readable
 * image or faces could not be looked for, which is not the same as no faces.
 */
async function scoreImage(file, { sidecar = faceSidecar } = {}) {
  const bytes = await fs.promises.readFile(file);
  // Turned upright first, since the sidecar's boxes are for the upright picture.
  const { width, height } = (await sharp(bytes).metadata()).autoOrient;
  const natural = await toGrey(
    sharp(bytes)
      .rotate()
      .flatten({ background: '#fff' })
      .resize({ ...fitTo(WORKING_SIZE), withoutEnlargement: true }),
  );
  const isSmall = Math.max(natural.width, natural.height) < WORKING_SIZE;
  const grey = isSmall ? await resizeGrey(natural, fitTo(WORKING_SIZE)) : natural;
  const boxes = await findFaces(file, grey, width, sidecar);
  return {
    width,
    height,
    sharpness: scoreSharpness(grey),
    exposure: scoreExposure(grey),
    // Enlarging would smooth the noise away.
    noise: scoreNoise(natural),
    composition: await scoreComposition(grey, boxes),
    face: await scoreFaces(grey, boxes),
  };
}

// Measure the face inside the finished thumbnail. Background texture and
// bright skies outside the box should not win a person a cover.
async function scorePortrait(buffer, face, quality = computeFaceQualityScore(face)) {
  const image = sharp(buffer);
  const region = toRegion(face, await image.metadata());
  const grey = await toGrey(image.extract(region).resize(FACE_SIZE, FACE_SIZE, { fit: 'fill' }));
  const frontal = face.landmarks ? measureFrontalness(face.landmarks) : 0.5;
  return (
    0.4 * quality +
    0.25 * scoreSharpness(grey).score +
    0.2 * scoreExposure(grey).score +
    0.15 * frontal
  );
}

module.exports = { scoreImage, scorePortrait, SCORING_VERSION };
