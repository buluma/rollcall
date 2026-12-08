import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeMusic } = require('../lib/tiktokMusic');

// The sound a TikTok post uses (RC-75), from each resolver's own shape.
describe('normalizeMusic', () => {
  test('reads tikwm music_info', () => {
    expect(
      normalizeMusic({
        id: '7301234567890123456',
        title: 'original sound - chef',
        play: 'https://example.com/a.mp3',
        cover: 'https://example.com/c.jpg',
        author: 'Chef',
        original: true,
        duration: 15,
        album: '',
      }),
    ).toEqual({
      id: '7301234567890123456',
      title: 'original sound - chef',
      author: 'Chef',
      original: true,
    });
  });

  test('reads a TikTok app (aweme) music object, preferring the string id', () => {
    expect(
      normalizeMusic({
        id: 7301234567890124000,
        id_str: '7301234567890123456',
        title: 'Espresso',
        author: 'Sabrina Carpenter',
        is_original: false,
      }),
    ).toEqual({
      id: '7301234567890123456',
      title: 'Espresso',
      author: 'Sabrina Carpenter',
      original: false,
    });
  });

  test('reads a TikTok web music object (authorName, mid)', () => {
    expect(
      normalizeMusic({ id: '123', title: 'Song', authorName: 'Band', original: false }),
    ).toEqual({ id: '123', title: 'Song', author: 'Band', original: false });
    expect(normalizeMusic({ mid: '456', title: 'x' })).toMatchObject({
      id: '456',
      author: null,
      original: null,
    });
  });

  test('is null without a usable id', () => {
    for (const raw of [
      null,
      undefined,
      'https://x/a.mp3',
      {},
      { id: '' },
      { id: 0 },
      { title: 'no id' },
    ]) {
      expect(normalizeMusic(raw)).toBe(null);
    }
  });

  test('trims and caps text, and treats blank text as missing', () => {
    const music = normalizeMusic({ id: '1', title: `  ${'x'.repeat(300)} `, author: '   ' });
    expect(music.title).toHaveLength(200);
    expect(music.author).toBe(null);
  });
});
