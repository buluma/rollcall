import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import childProcess from 'node:child_process';

const require = createRequire(import.meta.url);

// ROLLCALL_DATA_DIR must point at a temp dir (with a fresh
// require) or thumbnailer's THUMBS_DIR (derived from mediaMeta.js's
// config.DATA_DIR) would otherwise land in this repo's own ./data
// directory — same reasoning tests/dedupScanner.test.js already documents
// for its own hash cache.

describe('thumbnailer', () => {
  let mediaDir;
  let dataDir;
  let origEnv;
  let thumbnailer;
  let srcPath;

  function clearConfigModules() {
    for (const modulePath of [
      '../lib/thumbnailer',
      '../lib/mediaMeta',
      '../lib/sqliteStore',
      '../lib/config',
    ]) {
      delete require.cache[require.resolve(modulePath)];
    }
  }

  beforeEach(async () => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-thumb-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-thumb-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    clearConfigModules();
    thumbnailer = require('../lib/thumbnailer');

    srcPath = path.join(mediaDir, 'a.jpg');
    await sharp({
      create: {
        width: 1200,
        height: 800,
        channels: 3,
        background: { r: 30, g: 120, b: 200 },
      },
    })
      .jpeg()
      .toFile(srcPath);
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    clearConfigModules();
  });

  test('generates a resized cover-fit thumbnail and returns its media-thumbs URL', async () => {
    const url = await thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image');
    expect(url).toMatch(/^\/api\/media\/media-thumbs\/grid-[0-9a-f]{40}\.jpg$/);

    const thumbPath = path.join(dataDir, '.media-thumbs', path.basename(url));
    expect(fs.existsSync(thumbPath)).toBe(true);
    const meta = await sharp(thumbPath).metadata();
    expect(meta.width).toBe(thumbnailer.THUMB_SIZE);
    expect(meta.height).toBe(thumbnailer.THUMB_SIZE);
  });

  test('album thumbnails preserve the complete image and use a separate cache key', async () => {
    const grid = await thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image');
    const full = await thumbnailer.getOrCreateThumb(
      srcPath,
      'a.jpg',
      'image',
      path.join(dataDir, '.media-thumbs'),
      true,
    );
    expect(full).not.toBe(grid);
    const metadata = await sharp(
      path.join(dataDir, '.media-thumbs', path.basename(full)),
    ).metadata();
    expect(metadata.width).toBe(480);
    expect(metadata.height).toBe(320);
  });

  test('coalesces concurrent requests for the same uncached thumbnail', async () => {
    let writes = 0;
    const original = fs.renameSync;
    fs.renameSync = (...args) => {
      writes++;
      return original(...args);
    };
    try {
      const urls = await Promise.all(
        Array.from({ length: 12 }, () => thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image')),
      );
      expect(new Set(urls).size).toBe(1);
      expect(urls[0]).toBeTruthy();
      expect(writes).toBe(1);
    } finally {
      fs.renameSync = original;
    }
  });

  test('limits concurrent video decoders and shares duplicate work', async () => {
    const original = childProcess.execFile;
    let active = 0;
    let peak = 0;
    let decodes = 0;
    childProcess.execFile = (command, args, options, done) => {
      if (command === 'ffprobe') return Promise.resolve().then(() => done(null, '10', ''));
      active++;
      decodes++;
      peak = Math.max(peak, active);
      setTimeout(() => {
        fs.copyFileSync(srcPath, args.at(-1));
        active--;
        done(null, '', '');
      }, 25);
    };
    try {
      delete require.cache[require.resolve('../lib/thumbnailer')];
      const limited = require('../lib/thumbnailer');
      const requests = Array.from({ length: 6 }, (_, i) =>
        limited.getOrCreateThumb(srcPath, `video-${i}.mp4`, 'video'),
      );
      requests.push(limited.getOrCreateThumb(srcPath, 'video-0.mp4', 'video'));
      const urls = await Promise.all(requests);
      expect(urls.every(Boolean)).toBe(true);
      expect(peak).toBe(2);
      expect(decodes).toBe(6);
      expect(urls[0]).toBe(urls[6]);
    } finally {
      childProcess.execFile = original;
    }
  });

  test('reuses the cached thumbnail on a second call instead of regenerating it', async () => {
    const first = await thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image');
    const thumbPath = path.join(dataDir, '.media-thumbs', path.basename(first));
    const mtimeAfterFirst = fs.statSync(thumbPath).mtimeMs;

    const second = await thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image');
    expect(second).toBe(first);
    expect(fs.statSync(thumbPath).mtimeMs).toBe(mtimeAfterFirst);
  });

  test('regenerates once the source file is newer than the cached thumbnail', async () => {
    const url = await thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image');
    const thumbPath = path.join(dataDir, '.media-thumbs', path.basename(url));
    const mtimeAfterFirst = fs.statSync(thumbPath).mtimeMs;

    // Simulate the source file being replaced/re-encoded later — bump its
    // mtime well past the cached thumb's, same invalidation signal a real
    // re-download or hand-edit would produce.
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(srcPath, future, future);

    await thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image');
    expect(fs.statSync(thumbPath).mtimeMs).toBeGreaterThan(mtimeAfterFirst);
  });

  test("returns null (not a throw) when the source file doesn't exist", async () => {
    const url = await thumbnailer.getOrCreateThumb(
      path.join(mediaDir, 'missing.jpg'),
      'missing.jpg',
      'image',
    );
    expect(url).toBeNull();
  });

  test('two different relPaths never collide on the same cache filename', async () => {
    const otherPath = path.join(mediaDir, 'sub');
    fs.mkdirSync(otherPath);
    const nested = path.join(otherPath, 'a.jpg');
    fs.copyFileSync(srcPath, nested);

    const flatUrl = await thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image');
    const nestedUrl = await thumbnailer.getOrCreateThumb(nested, 'sub/a.jpg', 'image');
    expect(flatUrl).not.toBe(nestedUrl);
  });

  // createFaceRoutes() lets a host app mount /media-thumbs at a directory of
  // its own choosing — getOrCreateThumb has to write there too (not always
  // mediaMeta.THUMBS_DIR), or the URL it returns 404s against whatever's
  // actually being served.
  test('writes to the given thumbsDir instead of the default mediaMeta.THUMBS_DIR', async () => {
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-thumb-custom-'));
    try {
      const url = await thumbnailer.getOrCreateThumb(srcPath, 'a.jpg', 'image', customDir);
      const customPath = path.join(customDir, path.basename(url));
      const defaultPath = path.join(dataDir, '.media-thumbs', path.basename(url));
      expect(fs.existsSync(customPath)).toBe(true);
      expect(fs.existsSync(defaultPath)).toBe(false);
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  // sharp doesn't auto-orient by EXIF Orientation before resize() — a
  // source stored "sideways" (raw pixels landscape, tagged as needing a 90°
  // rotation to display correctly, as most phone photos are) must come out
  // the same way a viewer would see it, not however the raw bytes happen to
  // be laid out. Builds a source whose raw pixels are landscape (red left
  // half / blue right half) tagged with EXIF orientation 6 (rotate 90° CW
  // to display correctly) — after a correct rotate-then-cover-fit-resize,
  // rotating red-left/blue-right 90° CW puts red on top and blue on the
  // bottom, so a top-right sample pixel comes out red only if the rotation
  // was actually applied; if it wasn't, resize() operated on the raw
  // (still-landscape) pixels and that same sample lands in the blue half.
  test('orients the thumbnail by EXIF Orientation before resizing', async () => {
    const width = 200;
    const height = 100;
    const raw = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 3;
        if (x < width / 2) {
          raw[i] = 255; // red left half
        } else {
          raw[i + 2] = 255; // blue right half
        }
      }
    }
    const orientedPath = path.join(mediaDir, 'oriented.jpg');
    await sharp(raw, { raw: { width, height, channels: 3 } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(orientedPath);

    const url = await thumbnailer.getOrCreateThumb(orientedPath, 'oriented.jpg', 'image');
    const thumbPath = path.join(dataDir, '.media-thumbs', path.basename(url));
    const { data } = await sharp(thumbPath).raw().toBuffer({ resolveWithObject: true });
    const size = thumbnailer.THUMB_SIZE;
    // Top-right sample: red confirms the 90° CW rotation was applied
    // (top-half red after rotation); blue would mean it wasn't (resize ran
    // on the raw, still-landscape pixels, where the right half is blue).
    const idx = (Math.round(size * 0.2) * size + Math.round(size * 0.8)) * 3;
    expect(data[idx]).toBeGreaterThan(150); // red channel
    expect(data[idx + 2]).toBeLessThan(100); // blue channel
  });
});
