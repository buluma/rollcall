import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import sharp from 'sharp';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
// Measured sizes are stored in the database, so keep it out of ./data.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'album-covers-data-'));
process.env.ROLLCALL_DATA_DIR = dataDir;
const { albumFaceMetadata, visibleFaces } = require('../lib/albumCovers');
const thumbnailer = require('../lib/thumbnailer');
const videoTest =
  spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
    ? test
    : test.skip;

afterAll(() => {
  require('../lib/sqliteStore').close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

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
  videoTest('selects and renders the indexed video frame with its own face group', async () => {
    const file = path.join(root, 'clip.mp4');
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=400x600:r=1:d=1',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=400x600:r=1:d=1',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v',
      'mpeg4',
      file,
    ]);
    const url = '/media-files/clip.mp4';
    const frames = [
      { ...good, x: 390, score: 0.99, frameSec: 0 },
      { ...good, score: 0.95, frameSec: 1 },
    ];
    const result = await albumFaceMetadata(root, [{ url, type: 'video', description: '#clip' }], {
      [url]: frames,
    });
    expect(result.sizes[url]).toEqual({ width: 400, height: 600 });
    expect(result.frames[url]).toBe(1);
    expect(result.usable[url]).toEqual([frames[1]]);
    const thumbs = path.join(root, 'thumbs');
    const thumb = await thumbnailer.getOrCreateThumb(file, 'clip.mp4', 'video', thumbs, true, 1);
    const metadata = await sharp(path.join(thumbs, path.basename(thumb))).stats();
    expect(metadata.channels[2].mean).toBeGreaterThan(metadata.channels[0].mean);
    const first = await thumbnailer.getOrCreateThumb(file, 'clip.mp4', 'video', thumbs, true, 0);
    expect(first).not.toBe(thumb);
    const firstStats = await sharp(path.join(thumbs, path.basename(first))).stats();
    expect(firstStats.channels[0].mean).toBeGreaterThan(firstStats.channels[2].mean);
  });
});
