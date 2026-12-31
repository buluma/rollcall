import { describe, expect, test } from 'bun:test';
import clip from '../lib/clipIndex.js';
import scenes from '../lib/outdoorScenes.json';
import { MIN_SCORE, outdoorScore } from '../lib/outdoorScenes.js';

const vectorOf = (name) =>
  clip.decodeVector(scenes.scenes.find((scene) => scene.name === name).vector);

// "Likely outdoors" on the Search page (RC-181).
describe('outdoorScore', () => {
  test('is the best outdoor scene minus the best indoor one', () => {
    const beach = vectorOf('beach');
    const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
    const best = (outdoors) =>
      Math.max(
        ...scenes.scenes
          .filter((scene) => scene.outdoors === outdoors)
          .map((scene) => dot(beach, vectorOf(scene.name))),
      );
    expect(outdoorScore(beach)).toBeCloseTo(best(true) - best(false), 6);
  });

  test('scores outdoor scenes above the cutoff and indoor ones below it', () => {
    for (const { name, outdoors } of scenes.scenes) {
      expect([name, outdoorScore(vectorOf(name)) >= MIN_SCORE]).toEqual([name, outdoors]);
    }
  });

  test('has no score for a missing vector or one of another size', () => {
    expect(outdoorScore(null)).toBeNull();
    expect(outdoorScore(new Float32Array(768))).toBeNull();
  });

  // The cutoff and scene vectors were measured together on this model. After a
  // model change the precision is unknown, so measure again before editing this.
  test('belongs to the CLIP model the library is indexed with', () => {
    expect(scenes.embeddingVersion).toBe(clip.EMBEDDING_VERSION);
    expect(MIN_SCORE).toBe(0.005);
  });
});
