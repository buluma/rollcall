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
});
