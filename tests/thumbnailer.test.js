"use strict";

// FACE_DATA_DIR must point at a temp dir (via jest.resetModules() + a fresh
// require) or thumbnailer's THUMBS_DIR (derived from mediaMeta.js's
// config.DATA_DIR) would otherwise land in this repo's own ./data
// directory — same reasoning tests/dedupScanner.test.js already documents
// for its own hash cache.

const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

describe("thumbnailer", () => {
  let mediaDir;
  let dataDir;
  let origEnv;
  let thumbnailer;
  let srcPath;

  beforeEach(async () => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "fpi-thumb-media-"));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fpi-thumb-data-"));
    process.env.FACE_MEDIA_DIR = mediaDir;
    process.env.FACE_DATA_DIR = dataDir;
    jest.resetModules();
    thumbnailer = require("../lib/thumbnailer");

    srcPath = path.join(mediaDir, "a.jpg");
    await sharp({
      create: { width: 1200, height: 800, channels: 3, background: { r: 30, g: 120, b: 200 } },
    })
      .jpeg()
      .toFile(srcPath);
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("generates a resized cover-fit thumbnail and returns its media-thumbs URL", async () => {
    const url = await thumbnailer.getOrCreateThumb(srcPath, "a.jpg", "image");
    expect(url).toMatch(/^\/api\/media\/media-thumbs\/grid-[0-9a-f]{40}\.jpg$/);

    const thumbPath = path.join(dataDir, ".media-thumbs", path.basename(url));
    expect(fs.existsSync(thumbPath)).toBe(true);
    const meta = await sharp(thumbPath).metadata();
    expect(meta.width).toBe(thumbnailer.THUMB_SIZE);
    expect(meta.height).toBe(thumbnailer.THUMB_SIZE);
  });

  test("reuses the cached thumbnail on a second call instead of regenerating it", async () => {
    const first = await thumbnailer.getOrCreateThumb(srcPath, "a.jpg", "image");
    const thumbPath = path.join(dataDir, ".media-thumbs", path.basename(first));
    const mtimeAfterFirst = fs.statSync(thumbPath).mtimeMs;

    const second = await thumbnailer.getOrCreateThumb(srcPath, "a.jpg", "image");
    expect(second).toBe(first);
    expect(fs.statSync(thumbPath).mtimeMs).toBe(mtimeAfterFirst);
  });

  test("regenerates once the source file is newer than the cached thumbnail", async () => {
    const url = await thumbnailer.getOrCreateThumb(srcPath, "a.jpg", "image");
    const thumbPath = path.join(dataDir, ".media-thumbs", path.basename(url));
    const mtimeAfterFirst = fs.statSync(thumbPath).mtimeMs;

    // Simulate the source file being replaced/re-encoded later — bump its
    // mtime well past the cached thumb's, same invalidation signal a real
    // re-download or hand-edit would produce.
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(srcPath, future, future);

    await thumbnailer.getOrCreateThumb(srcPath, "a.jpg", "image");
    expect(fs.statSync(thumbPath).mtimeMs).toBeGreaterThan(mtimeAfterFirst);
  });

  test("returns null (not a throw) when the source file doesn't exist", async () => {
    const url = await thumbnailer.getOrCreateThumb(
      path.join(mediaDir, "missing.jpg"),
      "missing.jpg",
      "image",
    );
    expect(url).toBeNull();
  });

  test("two different relPaths never collide on the same cache filename", async () => {
    const otherPath = path.join(mediaDir, "sub");
    fs.mkdirSync(otherPath);
    const nested = path.join(otherPath, "a.jpg");
    fs.copyFileSync(srcPath, nested);

    const flatUrl = await thumbnailer.getOrCreateThumb(srcPath, "a.jpg", "image");
    const nestedUrl = await thumbnailer.getOrCreateThumb(nested, "sub/a.jpg", "image");
    expect(flatUrl).not.toBe(nestedUrl);
  });
});
