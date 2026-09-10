"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const sharp = require("sharp");

describe("dedupScanner", () => {
  let mediaDir;
  let dataDir;
  let origEnv;
  let dedupScanner;

  beforeEach(async () => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "fpi-dedup-media-"));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fpi-dedup-data-"));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
    dedupScanner = require("../lib/dedupScanner");

    // dHash compares each pixel to its right neighbor, so a flat solid-color
    // image always hashes to all-zero regardless of hue — these need an
    // actual gradient to produce a distinguishing fingerprint. "a" and "b"
    // are byte-identical left-to-right gradients (a "repost"); "c" is the
    // gradient reversed, which flips most of the hash's bits.
    const size = 64;
    function gradientBuffer(reversed) {
      const buf = Buffer.alloc(size * size * 3);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const v = reversed ? 255 - Math.floor((x / size) * 255) : Math.floor((x / size) * 255);
          const i = (y * size + x) * 3;
          buf[i] = v;
          buf[i + 1] = v;
          buf[i + 2] = v;
        }
      }
      return buf;
    }
    const raw = { raw: { width: size, height: size, channels: 3 } };
    await sharp(gradientBuffer(false), raw).jpeg().toFile(path.join(mediaDir, "a.jpg"));
    await sharp(gradientBuffer(false), raw).jpeg().toFile(path.join(mediaDir, "b.jpg"));
    await sharp(gradientBuffer(true), raw).jpeg().toFile(path.join(mediaDir, "c.jpg"));
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("hammingDistance is 0 for identical hashes and counts differing bits otherwise", () => {
    expect(dedupScanner.hammingDistance("00ff", "00ff")).toBe(0);
    expect(dedupScanner.hammingDistance("0000", "000f")).toBe(4);
    expect(dedupScanner.hammingDistance(null, "0000")).toBe(Infinity);
  });

  test("groups visually-identical images together and leaves a distinct one out", async () => {
    const files = [
      { url: "/media-files/a.jpg", type: "image" },
      { url: "/media-files/b.jpg", type: "image" },
      { url: "/media-files/c.jpg", type: "image" },
    ];
    const groups = await dedupScanner.scanAndGroup(mediaDir, files);
    expect(groups.length).toBe(1);
    const urls = groups[0].files.map((f) => f.url).sort();
    expect(urls).toEqual(["/media-files/a.jpg", "/media-files/b.jpg"]);
    // a.jpg and b.jpg are byte-identical images — every file's similarity is
    // relative to the group's own first (anchor) file, so a's own entry is
    // trivially 100% (distance to itself is 0) and b's should be too since
    // it's the identical repost, not just "close enough to pass threshold".
    for (const file of groups[0].files) {
      expect(file.similarity).toBe(100);
    }
  });

  test("caches hashes to disk and skips rehashing an unchanged file on a second scan", async () => {
    const files = [
      { url: "/media-files/a.jpg", type: "image" },
      { url: "/media-files/b.jpg", type: "image" },
    ];
    await dedupScanner.scanAndGroup(mediaDir, files);
    expect(fs.existsSync(dedupScanner.HASH_FILE)).toBe(true);
    const before = JSON.parse(fs.readFileSync(dedupScanner.HASH_FILE, "utf8"));

    const groups = await dedupScanner.scanAndGroup(mediaDir, files);
    const after = JSON.parse(fs.readFileSync(dedupScanner.HASH_FILE, "utf8"));

    expect(groups.length).toBe(1);
    expect(after["a.jpg"].mtimeMs).toBe(before["a.jpg"].mtimeMs);
    expect(after["a.jpg"].phash).toBe(before["a.jpg"].phash);
  });

  test("drops cache entries for files no longer present in the scan", async () => {
    await dedupScanner.scanAndGroup(mediaDir, [
      { url: "/media-files/a.jpg", type: "image" },
      { url: "/media-files/c.jpg", type: "image" },
    ]);
    await dedupScanner.scanAndGroup(mediaDir, [
      { url: "/media-files/a.jpg", type: "image" },
    ]);
    const cache = JSON.parse(fs.readFileSync(dedupScanner.HASH_FILE, "utf8"));
    expect(Object.keys(cache)).toEqual(["a.jpg"]);
  });

  test("does not cache a failed hash, so a transient failure is retried next scan", async () => {
    // A file scanMediaDir() saw but that fails to hash (corrupt, unreadable,
    // missing ffmpeg for a video) must not poison the cache with a null
    // entry keyed to its current mtime — that would look "fresh" forever
    // and the file would never be retried once whatever broke is fixed.
    fs.writeFileSync(path.join(mediaDir, "broken.jpg"), "not a real jpeg");
    const files = [{ url: "/media-files/broken.jpg", type: "image" }];

    const groups = await dedupScanner.scanAndGroup(mediaDir, files);
    expect(groups).toEqual([]);

    const cache = JSON.parse(fs.readFileSync(dedupScanner.HASH_FILE, "utf8"));
    expect(cache["broken.jpg"]).toBeUndefined();
  });

  test("returns no groups when nothing matches", async () => {
    const groups = await dedupScanner.scanAndGroup(mediaDir, [
      { url: "/media-files/c.jpg", type: "image" },
    ]);
    expect(groups).toEqual([]);
  });
});
