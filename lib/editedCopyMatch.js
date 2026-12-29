'use strict';

const { bitCount } = require('./similarShotGroups');

// Finds copies of one picture that a difference hash cannot see: crops,
// mirrored copies and visible edits (RC-160). Two steps, so pictures are never
// all compared with each other: stored CLIP vectors propose a few candidates
// per file, then the pictures themselves are aligned and compared.
//
// Pure functions over small arrays, so they can run in a worker thread.

// Side of the square greyscale preview each picture is compared as, and of the
// reduced copy used to find where one picture lies in the other.
const PREVIEW_SIZE = 64;
const COARSE_SIZE = 16;
const VECTOR_LENGTH = 512;

// Which files get compared. The vectors only have to put a copy among a file's
// nearest, so this is far looser than reverse search's cutoff, which decides on
// its own. For 100 pictures with 14 edits each, the source was among an edit's
// 16 nearest 98% of the time in a library of 830, and an estimated 74% at
// 30,000. Checking time grows with the number of candidates: 32 would add 6%.
const MIN_CANDIDATE_SIMILARITY = 0.7;
const MAX_CANDIDATES = 16;
// Vectors compared together, so that they stay in the CPU's cache.
const TILE = 128;

function resample(pixels, size, target) {
  if (size === target) return Float32Array.from(pixels);
  const out = new Float32Array(target * target);
  const step = size / target;
  // Area average, so shrinking does not alias.
  for (let y = 0; y < target; y++) {
    const top = y * step;
    const bottom = top + step;
    for (let x = 0; x < target; x++) {
      const left = x * step;
      const right = left + step;
      let sum = 0;
      let weight = 0;
      for (let sy = Math.floor(top); sy < bottom && sy < size; sy++) {
        const wy = Math.min(bottom, sy + 1) - Math.max(top, sy);
        for (let sx = Math.floor(left); sx < right && sx < size; sx++) {
          const w = wy * (Math.min(right, sx + 1) - Math.max(left, sx));
          sum += pixels[sy * size + sx] * w;
          weight += w;
        }
      }
      out[y * target + x] = sum / weight;
    }
  }
  return out;
}

function mirror(pixels, size) {
  const out = new Float32Array(pixels.length);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) out[y * size + x] = pixels[y * size + size - 1 - x];
  return out;
}

// Pixels with running totals of their values and squares, so the brightness and
// contrast of any rectangle take four lookups each instead of a loop.
function layer(pixels, size) {
  const width = size + 1;
  const sums = new Float64Array(width * width);
  const squares = new Float64Array(width * width);
  for (let y = 1; y <= size; y++) {
    let sum = 0;
    let square = 0;
    for (let x = 1; x <= size; x++) {
      const p = pixels[(y - 1) * size + x - 1];
      sum += p;
      square += p * p;
      sums[y * width + x] = sums[(y - 1) * width + x] + sum;
      squares[y * width + x] = squares[(y - 1) * width + x] + square;
    }
  }
  return { pixels, size, sums, squares };
}

function total(table, width, x, y, w, h) {
  const top = y * width + x;
  const bottom = top + h * width;
  return table[bottom + w] - table[bottom] - table[top + w] + table[top];
}

// Correlation of a w x h rectangle of `inner` at (x, y) with `outer` at (x + dx,
// y + dy). Independent of brightness and contrast.
function correlation(outer, inner, x, y, w, h, dx, dy) {
  const n = w * h;
  const a = total(inner.sums, inner.size + 1, x, y, w, h);
  const b = total(outer.sums, outer.size + 1, x + dx, y + dy, w, h);
  const variance =
    (total(inner.squares, inner.size + 1, x, y, w, h) - (a * a) / n) *
    (total(outer.squares, outer.size + 1, x + dx, y + dy, w, h) - (b * b) / n);
  if (!(variance > 1e-6)) return 0;
  const p = inner.pixels;
  const q = outer.pixels;
  let products = 0;
  for (let row = 0; row < h; row++) {
    let i = (y + row) * inner.size + x;
    let j = (y + dy + row) * outer.size + x + dx;
    for (const end = i + w; i < end; i++, j++) products += p[i] * q[j];
  }
  return (products - (a * b) / n) / Math.sqrt(variance);
}

// Side of the inner picture relative to the outer one, for crops that keep from
// all to half of each side.
const SCALES = [1, 0.875, 0.75, 0.625, 0.5];
// Previews are square cuts from the middle, so a crop of a tall picture can
// reach past the preview of the whole one. Allow this share to hang over.
const MAX_OVERHANG = 0.25;
const BLOCK = 8;
// Blocks flatter than this (sky, borders) correlate with anything.
const MIN_BLOCK_VARIANCE = 40;
const MIN_BLOCK_CORRELATION = 0.8;
// Calibrated on the same edits against the 900 closest pairs of different
// pictures the hash also keeps apart: 0.75 accepted 2 of those, near-identical
// frames of one scene; 0.7 accepted 14 for 4% more of the edits.
const MIN_AGREEMENT = 0.75;
const MIN_BLOCKS = 10;
// Skip the slower exact alignment when no rough position fits at least this well.
const MIN_COARSE_SCORE = 0.75;

// Keeps the best position in `best`, over the part where the two overlap.
function tryPlace(outer, inner, dx, dy, best) {
  const x = Math.max(0, -dx);
  const y = Math.max(0, -dy);
  const w = Math.min(inner.size, outer.size - dx) - x;
  const h = Math.min(inner.size, outer.size - dy) - y;
  const score = correlation(outer, inner, x, y, w, h, dx, dy);
  if (score > best.score) Object.assign(best, { score, dx, dy, inner });
}

/** A preview at every size the search needs. */
function preparePreview(pixels) {
  const full = layer(Float32Array.from(pixels), PREVIEW_SIZE);
  const scaled = SCALES.map((scale) => {
    const side = Math.round(COARSE_SIZE * scale);
    return layer(resample(pixels, PREVIEW_SIZE, side), side);
  });
  return { full, scaled, coarse: scaled[0] };
}

// Best rough position of `inner` on `outer` at each scale, on reduced copies.
function coarseSearch(outer, inner) {
  return inner.scaled.map((small) => {
    const best = { score: -1 };
    const over = Math.floor(small.size * MAX_OVERHANG);
    const end = COARSE_SIZE - small.size + over;
    for (let dy = -over; dy <= end; dy++)
      for (let dx = -over; dx <= end; dx++) tryPlace(outer.coarse, small, dx, dy, best);
    return best;
  });
}

// Sharpens a rough position to one pixel of the full preview, trying the sides
// between that scale and its neighbours.
function refine(outer, inner, start) {
  const ratio = PREVIEW_SIZE / COARSE_SIZE;
  const middle = start.inner.size * ratio;
  const best = { score: -1 };
  for (let side = middle - 4; side <= Math.min(PREVIEW_SIZE, middle + 4); side += 2) {
    const small = layer(resample(inner.full.pixels, PREVIEW_SIZE, side), side);
    const x = Math.round(start.dx * ratio + (middle - side) / 2);
    const y = Math.round(start.dy * ratio + (middle - side) / 2);
    const near = { score: -1, dx: x, dy: y };
    for (let dy = y - 2; dy <= y + 2; dy += 2)
      for (let dx = x - 2; dx <= x + 2; dx += 2) tryPlace(outer.full, small, dx, dy, near);
    for (let dy = near.dy - 1, endY = dy + 2, startX = near.dx - 1; dy <= endY; dy++)
      for (let dx = startX; dx <= startX + 2; dx++) tryPlace(outer.full, small, dx, dy, near);
    if (near.score > best.score) Object.assign(best, near);
  }
  return best;
}

// Share of the detailed blocks that agree on their own. A different shot of the
// same scene lines up in places; a copy lines up everywhere but its edits.
function agreement(outer, { inner, dx, dy }) {
  const n = BLOCK * BLOCK;
  let blocks = 0;
  let agreeing = 0;
  for (let y = Math.max(0, -dy); y + BLOCK <= Math.min(inner.size, outer.size - dy); y += BLOCK)
    for (let x = Math.max(0, -dx); x + BLOCK <= Math.min(inner.size, outer.size - dx); x += BLOCK) {
      const mean = total(inner.sums, inner.size + 1, x, y, BLOCK, BLOCK) / n;
      const square = total(inner.squares, inner.size + 1, x, y, BLOCK, BLOCK) / n;
      if (square - mean * mean < MIN_BLOCK_VARIANCE) continue;
      blocks++;
      if (correlation(outer, inner, x, y, BLOCK, BLOCK, dx, dy) >= MIN_BLOCK_CORRELATION)
        agreeing++;
    }
  return { blocks, share: blocks ? agreeing / blocks : 0 };
}

/**
 * Whether two prepared previews show the same picture, either way round.
 * `flipped` is the first one's mirror image, prepared.
 */
function compare(a, flipped, b) {
  let best = { share: -1 };
  const consider = (outer, placed, mirrored) => {
    const found = agreement(outer.full, placed);
    if (found.share > best.share) best = { ...found, mirrored };
  };
  const judge = () => ({
    ...best,
    copy: best.share >= MIN_AGREEMENT && best.blocks >= MIN_BLOCKS,
  });
  // Same framing first. A bold caption outweighs the rest of the picture in the
  // search below, but only spoils its own blocks here.
  consider(a, { inner: b.full, dx: 0, dy: 0 }, false);
  consider(flipped, { inner: b.full, dx: 0, dy: 0 }, true);
  if (best.share >= MIN_AGREEMENT) return judge();
  const starts = [];
  for (const [first, mirrored] of [
    [a, false],
    [flipped, true],
  ])
    for (const [outer, inner] of [
      [first, b],
      [b, first],
    ])
      for (const start of coarseSearch(outer, inner))
        if (start.score >= MIN_COARSE_SCORE) starts.push({ start, outer, inner, mirrored });
  starts.sort((x, y) => y.start.score - x.start.score);
  for (const { start, outer, inner, mirrored } of starts.slice(0, 2))
    consider(outer, refine(outer, inner, start), mirrored);
  return judge();
}

// Eight running sums let the CPU overlap the work, which matters for the
// hundreds of millions of pairs in a large library.
function similarity(vectors, i, j) {
  let a = 0;
  let b = 0;
  let c = 0;
  let d = 0;
  let e = 0;
  let f = 0;
  let g = 0;
  let h = 0;
  for (const end = i + VECTOR_LENGTH; i < end; i += 8, j += 8) {
    a += vectors[i] * vectors[j];
    b += vectors[i + 1] * vectors[j + 1];
    c += vectors[i + 2] * vectors[j + 2];
    d += vectors[i + 3] * vectors[j + 3];
    e += vectors[i + 4] * vectors[j + 4];
    f += vectors[i + 5] * vectors[j + 5];
    g += vectors[i + 6] * vectors[j + 6];
    h += vectors[i + 7] * vectors[j + 7];
  }
  return a + b + c + d + e + f + g + h;
}

/**
 * Pairs of files worth comparing: each file's closest few by CLIP vector.
 * `vectors` holds one normalised vector per entry of `types`, back to back.
 */
function findCandidates(vectors, types, onProgress = () => {}) {
  const count = types.length;
  // Each file's nearest so far, best first, in flat arrays.
  const ids = new Int32Array(count * MAX_CANDIDATES).fill(-1);
  const scores = new Float32Array(count * MAX_CANDIDATES).fill(MIN_CANDIDATE_SIMILARITY);
  const keep = (from, to, score) => {
    const first = from * MAX_CANDIDATES;
    let at = first + MAX_CANDIDATES - 1;
    if (score <= scores[at]) return;
    for (; at > first && scores[at - 1] < score; at--) {
      scores[at] = scores[at - 1];
      ids[at] = ids[at - 1];
    }
    scores[at] = score;
    ids[at] = to;
  };
  for (let top = 0; top < count; top += TILE) {
    const bottom = Math.min(count, top + TILE);
    for (let left = top; left < count; left += TILE) {
      const right = Math.min(count, left + TILE);
      for (let a = top; a < bottom; a++)
        for (let b = Math.max(a + 1, left); b < right; b++) {
          if (types[a] !== types[b]) continue;
          const score = similarity(vectors, a * VECTOR_LENGTH, b * VECTOR_LENGTH);
          if (score <= MIN_CANDIDATE_SIMILARITY) continue;
          keep(a, b, score);
          keep(b, a, score);
        }
    }
    onProgress(bottom);
  }
  const nearest = (from) => ids.subarray(from * MAX_CANDIDATES, (from + 1) * MAX_CANDIDATES);
  // Flat: first, second, first, second.
  const pairs = [];
  for (let a = 0; a < count; a++)
    for (const b of nearest(a))
      // Listed by both files: take it once, from the lower one. Pairs stay grouped
      // by their first file, which verifyPairs() relies on for speed.
      if (b >= 0 && (a < b || !nearest(b).includes(a))) pairs.push(a, b);
  return Int32Array.from(pairs);
}

/**
 * The pairs whose pictures really are copies. `previews` holds the pixels of
 * every file's preview, back to back.
 */
function verifyPairs(previews, pairs, onProgress = () => {}) {
  const size = PREVIEW_SIZE * PREVIEW_SIZE;
  const pixelsOf = (index) => previews.subarray(index * size, (index + 1) * size);
  const matches = [];
  let current = -1;
  let prepared;
  let flipped;
  for (let i = 0; i < pairs.length; i += 2) {
    const [a, b] = [pairs[i], pairs[i + 1]];
    if (a !== current) {
      current = a;
      prepared = preparePreview(pixelsOf(a));
      flipped = preparePreview(mirror(pixelsOf(a), PREVIEW_SIZE));
    }
    const { copy, mirrored } = compare(prepared, flipped, preparePreview(pixelsOf(b)));
    if (copy) matches.push({ a, b, mirrored });
    if (i % 400 === 0) onProgress(i / 2);
  }
  return matches;
}

function hashDistance(a, b) {
  const half = (hash, from) => parseInt(hash.slice(from, from + 8), 16);
  return bitCount(half(a, 0) ^ half(b, 0)) + bitCount(half(a, 8) ^ half(b, 8));
}

/**
 * Adds matched sets to each other. A set only takes in sets matched directly to
 * it, never matches of matches, so look-alikes cannot chain into one group.
 * Sets keep the members they came with, so nothing the hash found is lost.
 */
function joinEditedCopies(sets, matches, hashes) {
  const linked = sets.map(() => []);
  for (const { a, b, mirrored } of matches) {
    linked[a].push({ set: b, mirrored });
    linked[b].push({ set: a, mirrored });
  }
  const taken = new Set();
  const groups = [];
  sets.forEach((members, index) => {
    if (taken.has(index)) return;
    taken.add(index);
    const files = members.map((file) => ({
      url: file.url,
      type: file.type,
      distance: file.distance,
    }));
    for (const { set, mirrored } of linked[index]) {
      if (taken.has(set)) continue;
      taken.add(set);
      for (const { url, type } of sets[set])
        files.push({
          url,
          type,
          distance: hashDistance(hashes.get(files[0].url), hashes.get(url)),
          match: mirrored ? 'mirrored' : 'edited',
        });
    }
    if (files.length > 1) groups.push({ files });
  });
  return groups;
}

module.exports = {
  PREVIEW_SIZE,
  VECTOR_LENGTH,
  preparePreview,
  mirror,
  compare,
  findCandidates,
  verifyPairs,
  joinEditedCopies,
};
