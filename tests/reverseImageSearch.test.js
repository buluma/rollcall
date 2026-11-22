'use strict';

const { describe, test, expect } = require('bun:test');
const { search, cosineSimilarity } = require('../lib/reverseImageSearch');

describe('reverse image search ranking', () => {
  test('returns ranked matches only from explicitly authorized records', () => {
    const hash = 'a'.repeat(64);
    const result = search({ sha256: hash, dhash: '0000000000000000' }, [
      { authorized: true, sourceUrl: 'https://example.com/near', dhash: '0000000000000001' },
      { authorized: false, sourceUrl: 'https://example.com/private', sha256: hash },
      { sourceUrl: 'https://example.com/unknown', sha256: hash },
      {
        authorized: true,
        sourceUrl: 'https://example.com/exact',
        sha256: hash.toUpperCase(),
        context: { caption: 'hello' },
      },
    ]);
    expect(result.map((item) => item.sourceUrl)).toEqual([
      'https://example.com/exact',
      'https://example.com/near',
    ]);
    expect(result[0].context.caption).toBe('hello');
    expect(result[0].evidence[0].kind).toBe('exact');
    expect(result[1].evidence[0].distance).toBe(1);
  });

  test('returns face regions as candidate evidence without assigning an identity', () => {
    const embedding = Array(512).fill(1);
    const result = search({ faces: [{ embedding, region: { x: 1 } }] }, [
      {
        authorized: true,
        sourceUrl: 'https://example.com/post',
        faces: [{ embedding, region: { x: 2 } }],
      },
    ]);
    expect(result[0].evidence[0]).toEqual({
      kind: 'face',
      score: 1,
      queryRegion: { x: 1 },
      region: { x: 2 },
    });
    expect(result[0].identity).toBeUndefined();
    expect(cosineSimilarity(Array(512).fill(0), embedding)).toBeNull();
    expect(cosineSimilarity([1], [1])).toBeNull();
  });

  // CLIP vectors catch crops and overlays that shift a dHash too far (RC-12).
  test('adds CLIP visual evidence at or above the similarity cutoff', () => {
    const unit = (axis, strength = 1) => {
      const v = new Float32Array(512);
      v[axis] = strength;
      v[511] = Math.sqrt(Math.max(0, 1 - strength * strength));
      return v;
    };
    const query = { dhash: '0000000000000000', clip: unit(0) };
    const result = search(query, [
      // dHash far off (as after a crop), CLIP close: found via CLIP only.
      {
        authorized: true,
        sourceUrl: 'https://example.com/cropped',
        dhash: 'ffffffffffffffff',
        clip: unit(0, 0.95),
      },
      // A video: no dHash at all, still found visually.
      {
        authorized: true,
        sourceUrl: 'https://example.com/video',
        mediaType: 'video',
        clip: unit(0, 0.93),
      },
      // Below the cutoff: not a match.
      { authorized: true, sourceUrl: 'https://example.com/similar-scene', clip: unit(0, 0.9) },
    ]);

    expect(result.map((r) => r.sourceUrl)).toEqual([
      'https://example.com/cropped',
      'https://example.com/video',
    ]);
    expect(result[0].evidence).toEqual([
      { kind: 'visual', method: 'clip', score: expect.closeTo(0.95, 5) },
    ]);
  });

  test('tags dHash evidence with its method and ignores CLIP when either side lacks a vector', () => {
    const result = search({ dhash: '0000000000000000' }, [
      {
        authorized: true,
        sourceUrl: 'https://example.com/near',
        dhash: '0000000000000001',
        clip: new Float32Array(512).fill(0.04),
      },
    ]);
    expect(result[0].evidence).toEqual([
      { kind: 'visual', method: 'dhash', score: 1 - 1 / 64, distance: 1 },
    ]);
  });
});
