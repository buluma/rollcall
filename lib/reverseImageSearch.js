'use strict';

const { hammingDistance } = require('./dedupScanner');

// Scores describe similarity, not a probability that two faces belong to the
// same person. Invalid or zero-length vectors are never considered matches.
function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== 512 || b.length !== 512) return null;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return null;
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa && bb ? Math.max(-1, Math.min(1, dot / Math.sqrt(aa * bb))) : null;
}

// CLIP cosine at or above which two pictures count as the same image
// (RC-12). Calibrated on 12 library photos: a query cropped 10% scored at
// least 0.932 against its own stored vector (20% crop or a text band: at
// least 0.888 / 0.904), while the best *other* file had a median of 0.918;
// the few others above the cutoff are mostly real near-duplicates.
const MIN_CLIP_SIMILARITY = 0.92;

function dot(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return null;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return Number.isFinite(sum) ? sum : null;
}

/** Rank an already authorized index. Authorization is deliberately fail closed. */
function search(
  query,
  records,
  { maxHashDistance = 8, minFaceSimilarity = 0.5, minClipSimilarity = MIN_CLIP_SIMILARITY } = {},
) {
  const results = [];
  for (const record of records) {
    if (record.authorized !== true || !record.sourceUrl) continue;
    const evidence = [];
    if (
      /^[a-f0-9]{64}$/i.test(query.sha256 || '') &&
      query.sha256.toLowerCase() === String(record.sha256).toLowerCase()
    ) {
      evidence.push({ kind: 'exact', score: 1 });
    } else if (
      /^[a-f0-9]{16}$/i.test(query.dhash || '') &&
      /^[a-f0-9]{16}$/i.test(record.dhash || '')
    ) {
      const distance = hammingDistance(query.dhash, record.dhash);
      if (distance <= maxHashDistance)
        evidence.push({ kind: 'visual', method: 'dhash', score: 1 - distance / 64, distance });
    }
    // CLIP vectors are L2-normalised by the sidecar, so the dot product is
    // the cosine. They survive crops and overlays, and cover videos, which
    // have no dHash.
    if (!evidence.some((item) => item.kind === 'exact')) {
      const clip = dot(query.clip, record.clip);
      if (clip !== null && clip >= minClipSimilarity)
        evidence.push({ kind: 'visual', method: 'clip', score: Math.min(1, clip) });
    }
    for (const queryFace of query.faces || []) {
      for (const face of record.faces || []) {
        const score = cosineSimilarity(queryFace.embedding, face.embedding);
        if (score !== null && score >= minFaceSimilarity) {
          evidence.push({
            kind: 'face',
            score,
            queryRegion: queryFace.region || null,
            region: face.region || null,
          });
        }
      }
    }
    if (!evidence.length) continue;
    evidence.sort((a, b) => b.score - a.score);
    results.push({
      sourceUrl: record.sourceUrl,
      mediaUrl: record.mediaUrl || null,
      mediaType: record.mediaType || null,
      context: record.context || {},
      evidence,
    });
  }
  return results.sort((a, b) => b.evidence[0].score - a.evidence[0].score);
}

module.exports = { search, cosineSimilarity, MIN_CLIP_SIMILARITY };
