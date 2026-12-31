'use strict';

// "Likely outdoors" (RC-181): compares a file's stored CLIP vector with a fixed
// list of scenes. The score is how far the best outdoor scene is ahead of the
// best indoor one.
//
// outdoorScenes.json holds the scene vectors instead of asking the sidecar for
// them: they are what was measured, and the filter works without a sidecar.
// Each is the mean of the /embed-text vectors of its nouns (with "a" where one
// is missing) in every template.
//
// The cutoff was fixed first and then tested once, on 180 thumbnails from
// different accounts: 79 of 80 "outdoors" answers were right (95% interval 93
// to 99.8%), but only about a third of the outdoor files are found. Do not
// lower it, or change the model or the scenes, without measuring again on new
// files. "Indoors" was right too seldom (49 of 60) to offer, so a file below
// the cutoff is unknown, not indoors.

const { decodeVector } = require('./clipIndex');
const { minScore: MIN_SCORE, scenes } = require('./outdoorScenes.json');

// Decoded on first use.
let decoded;
function sceneVectors() {
  decoded ??= scenes.map(({ outdoors, vector }) => ({ outdoors, vector: decodeVector(vector) }));
  return decoded;
}

// Keyed by the vector itself, which clipIndex replaces when a file is indexed
// again, so a score follows the stored vector. As in smart search, a file that
// was overwritten keeps its old vector until then: checking every file on disk
// would cost more than the filter does.
const scores = new WeakMap();

function outdoorScore(vector) {
  const known = sceneVectors();
  const size = known[0].vector.length;
  if (vector?.length !== size) return null;
  let score = scores.get(vector);
  if (score === undefined) {
    let outdoor = -Infinity;
    let indoor = -Infinity;
    for (const scene of known) {
      let sum = 0;
      for (let i = 0; i < size; i++) sum += vector[i] * scene.vector[i];
      if (scene.outdoors) outdoor = Math.max(outdoor, sum);
      else indoor = Math.max(indoor, sum);
    }
    score = outdoor - indoor;
    scores.set(vector, score);
  }
  return score;
}

module.exports = { outdoorScore, MIN_SCORE };
