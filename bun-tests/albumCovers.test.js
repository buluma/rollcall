import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { albumFaceMetadata, visibleFaces } = require('../lib/albumCovers');

describe('album face metadata', () => {
  let root;
  const good = { x: 100, y: 120, w: 80, h: 90, score: 0.9 };
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'album-covers-'));
    await sharp({ create: { width: 400, height: 600, channels: 3, background: '#888' } })
      .jpeg()
      .toFile(path.join(root, 'photo.jpg'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('rejects clipped, tiny, uncertain and malformed faces', () => {
    const size = { width: 400, height: 600 };
    expect(visibleFaces([good], size)).toBe(true);
    expect(visibleFaces([{ ...good, x: 390 }], size)).toBe(false);
    expect(visibleFaces([{ ...good, y: 0 }], size)).toBe(false);
    expect(visibleFaces([{ ...good, w: 10 }], size)).toBe(false);
    expect(visibleFaces([{ ...good, score: 0.1 }], size)).toBe(false);
    expect(visibleFaces([{ ...good, x: NaN }], size)).toBe(false);
    expect(visibleFaces([], size)).toBe(false);
    expect(visibleFaces([good], null)).toBe(false);
  });

  test('reads and caches dimensions and ignores missing, non-album and out-of-root media', async () => {
    const url = '/media-files/photo.jpg';
    const files = [
      { url, description: '#portrait' },
      { url: '/media-files/missing.jpg', description: '#portrait' },
      { url: '/media-files/../outside.jpg', description: '#portrait' },
      { url: '/media-files/untagged.jpg', description: 'untagged' },
    ];
    const faces = Object.fromEntries(files.map((file) => [file.url, [good]]));
    const first = await albumFaceMetadata(root, files, faces);
    expect(first.sizes[url]).toEqual({ width: 400, height: 600 });
    expect(first.usable[url]).toEqual([good]);
    expect(Object.keys(first.usable)).toEqual([url]);
    const again = await albumFaceMetadata(root, files, faces);
    expect(again.sizes[url]).toEqual(first.sizes[url]);
  });
});
