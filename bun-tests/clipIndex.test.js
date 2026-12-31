import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createClipIndex,
  runBackfillRound,
  MAX_RESULTS,
  MIN_MARGIN_OVER_MEDIAN,
  SIMILAR_MARGIN_OVER_MEDIAN,
} = require('../lib/clipIndex');

// Unit vector pointing mostly along `axis`, so dot products are predictable.
function vec(axis, strength = 1) {
  const v = new Float32Array(512).fill(0);
  v[axis] = strength;
  v[511] = Math.sqrt(Math.max(0, 1 - strength * strength));
  return v;
}

// Store rows are plain JSON, so a JSON round trip stands in for a real copy.
const clone = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    set: (ns, value, key) => rows.set(`${ns}/${key}`, clone(value)),
    get: (ns, key) => clone(rows.get(`${ns}/${key}`)),
    remove: (ns, key) => rows.delete(`${ns}/${key}`),
    listAll: (ns) =>
      [...rows.entries()].filter(([k]) => k.startsWith(`${ns}/`)).map(([, v]) => clone(v)),
  };
}

describe('clipIndex', () => {
  let dir;
  let store;
  let sidecar;
  let thumbPath;
  const files = [
    { url: '/media-files/a.jpg', type: 'image' },
    { url: '/media-files/b.mp4', type: 'video' },
    { url: '/media-files/c.jpg', type: 'image' },
  ];

  function index(overrides = {}) {
    return createClipIndex({
      store,
      sidecar,
      thumbPath,
      resolvePath: (url) => path.join(dir, url.slice('/media-files/'.length)),
      ...overrides,
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-index-'));
    for (const f of files) fs.writeFileSync(path.join(dir, f.url.split('/').pop()), f.url);
    store = memoryStore();
    const vectors = { 'a.jpg': vec(0), 'b.mp4': vec(1), 'c.jpg': vec(2) };
    sidecar = {
      embedImage: mock(async (buf) => ({ ok: true, embedding: vectors[buf.toString()] })),
      embedText: mock(async () => ({ ok: true, embedding: vec(0) })),
    };
    // The thumbnail is "the file name" so the fake sidecar knows which vector to return.
    thumbPath = mock(async (absPath) => {
      const out = `${absPath}.thumb`;
      fs.writeFileSync(out, path.basename(absPath));
      return out;
    });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('backfill embeds every file from its thumbnail and status reflects it', async () => {
    const clip = index();
    expect(clip.status(files)).toEqual({ total: 3, embedded: 0 });

    const result = await clip.backfill(files, { pauseMs: 0 });

    expect(result).toEqual({ embedded: 3, failed: 0, stoppedEarly: false });
    expect(clip.status(files)).toEqual({ total: 3, embedded: 3 });
    expect(thumbPath).toHaveBeenCalledWith(path.join(dir, 'b.mp4'), 'b.mp4', 'video');
    expect(store.rows.size).toBe(3);
  });

  test('is caught up once every file is embedded or set aside as broken', async () => {
    const clip = index();
    expect(clip.isCaughtUp(files)).toBe(false);
    expect(clip.isEmbedding()).toBe(false);
    sidecar.embedImage.mockImplementation(async (buf) => {
      expect(clip.isEmbedding()).toBe(true);
      return buf.toString() === 'b.mp4'
        ? { ok: false, error: 'image_decode_failed' }
        : { ok: true, embedding: vec(0) };
    });

    await clip.backfill(files, { pauseMs: 0 });
    expect(clip.isEmbedding()).toBe(false);
    expect(clip.isCaughtUp(files)).toBe(false);
    for (let round = 0; round < 2; round++) await clip.backfill(files, { pauseMs: 0 });
    expect(clip.isCaughtUp(files)).toBe(true);
  });

  test('opt-in batches store ordered successes and keep failed files pending', async () => {
    sidecar.embedImages = mock(async () => ({
      ok: true,
      results: [
        { ok: true, embedding: vec(2) },
        { ok: false, error: 'image_decode_failed' },
        { ok: true, embedding: vec(0) },
      ],
    }));
    const clip = index();
    const result = await clip.backfill(files, { batchSize: 3, pauseMs: 0 });
    expect(result).toEqual({
      embedded: 2,
      failed: 1,
      stoppedEarly: false,
      lastError: 'image_decode_failed',
    });
    expect(sidecar.embedImages.mock.calls[0][0].map((buffer) => buffer.toString())).toEqual([
      'a.jpg',
      'b.mp4',
      'c.jpg',
    ]);
    expect(sidecar.embedImage).not.toHaveBeenCalled();
    expect(clip.vectorFor(files[0].url)).toEqual(vec(2));
    expect(clip.vectorFor(files[1].url)).toBeNull();
    expect(clip.vectorFor(files[2].url)).toEqual(vec(0));
  });

  test('an older sidecar falls back to singles for the rest of the round', async () => {
    sidecar.embedImages = mock(async () => ({ ok: false, status: 404, error: 'http_404' }));
    const more = [...files, { url: '/media-files/d.jpg', type: 'image' }];
    fs.writeFileSync(path.join(dir, 'd.jpg'), 'd');
    sidecar.embedImage.mockResolvedValue({ ok: true, embedding: vec(0) });
    const clip = index();
    expect(await clip.backfill(more, { batchSize: 2, pauseMs: 0 })).toEqual({
      embedded: 4,
      failed: 0,
      stoppedEarly: false,
    });
    expect(sidecar.embedImages).toHaveBeenCalledTimes(1);
    expect(sidecar.embedImage).toHaveBeenCalledTimes(4);
  });

  test('a batch-wide sidecar failure consumes the current failure budget', async () => {
    sidecar.embedImages = mock(async () => ({ ok: false, status: 503, error: 'sidecar_busy' }));
    const clip = index();
    expect(
      await clip.backfill(files, {
        batchSize: 8,
        maxConsecutiveFailures: 2,
        pauseMs: 0,
      }),
    ).toEqual({ embedded: 0, failed: 2, stoppedEarly: true, lastError: 'sidecar_busy' });
    expect(sidecar.embedImages.mock.calls[0][0]).toHaveLength(2);
    expect(sidecar.embedImage).not.toHaveBeenCalled();
    expect(clip.pendingFiles(files)).toEqual(files);
  });

  test('vectors survive a new index instance (they live in the store)', async () => {
    await index().backfill(files, { pauseMs: 0 });
    sidecar.embedImage.mockClear();

    const reloaded = index();
    expect(reloaded.status(files)).toEqual({ total: 3, embedded: 3 });
    expect(await reloaded.backfill(files, { pauseMs: 0 })).toEqual({
      embedded: 0,
      failed: 0,
      stoppedEarly: false,
    });
    expect(sidecar.embedImage).not.toHaveBeenCalled();
  });

  test('a changed file is re-embedded', async () => {
    const clip = index();
    await clip.backfill(files, { pauseMs: 0 });
    const changed = path.join(dir, 'c.jpg');
    fs.writeFileSync(changed, 'a longer replacement body');

    expect(clip.pendingFiles(files).map((f) => f.url)).toEqual(['/media-files/c.jpg']);
  });

  test('stops a backfill after repeated sidecar failures', async () => {
    sidecar.embedImage.mockResolvedValue({ ok: false, error: 'tagger_not_ready' });
    const many = Array.from({ length: 6 }, (_, i) => ({
      url: `/media-files/a.jpg?${i}`,
      type: 'image',
    }));
    const clip = index({ resolvePath: () => path.join(dir, 'a.jpg') });

    const result = await clip.backfill(many, { pauseMs: 0, maxConsecutiveFailures: 3 });

    expect(result).toEqual({
      embedded: 0,
      failed: 3,
      stoppedEarly: true,
      lastError: 'tagger_not_ready',
    });
  });

  test('a missing thumbnail counts as a failure, not a crash', async () => {
    thumbPath.mockResolvedValue(null);
    const result = await index().backfill(files.slice(0, 1), { pauseMs: 0 });
    expect(result).toEqual({
      embedded: 0,
      failed: 1,
      stoppedEarly: false,
      lastError: 'thumbnail_failed',
    });
  });

  // RC-61: pending files are walked newest-first and a failed file stores no
  // row, so a run of local failures at the head used to end every round
  // before a single good file was reached.
  test('local per-file failures at the head do not block the files behind them', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({
      url: `/media-files/f${i}.jpg`,
      type: 'image',
    }));
    for (const f of many) fs.writeFileSync(path.join(dir, f.url.split('/').pop()), f.url);
    thumbPath.mockImplementation(async (absPath) => {
      const n = Number(path.basename(absPath).match(/\d+/)[0]);
      if (n < 5) return null;
      const out = `${absPath}.thumb`;
      fs.writeFileSync(out, 'a.jpg');
      return out;
    });
    const clip = index();

    const result = await clip.backfill(many, { pauseMs: 0, maxConsecutiveFailures: 5 });

    expect(result).toEqual({
      embedded: 5,
      failed: 5,
      stoppedEarly: false,
      lastError: 'thumbnail_failed',
    });
    expect(store.rows.size).toBe(5);
  });

  test('sidecar failures behind local failures still stop the round early', async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      url: `/media-files/f${i}.jpg`,
      type: 'image',
    }));
    for (const f of many) fs.writeFileSync(path.join(dir, f.url.split('/').pop()), f.url);
    thumbPath.mockImplementation(async (absPath) => {
      if (/f[0-2]\.jpg$/.test(absPath)) return null;
      const out = `${absPath}.thumb`;
      fs.writeFileSync(out, 'a.jpg');
      return out;
    });
    sidecar.embedImage.mockResolvedValue({ ok: false, error: 'ECONNREFUSED' });

    const result = await index().backfill(many, { pauseMs: 0, maxConsecutiveFailures: 3 });

    expect(result).toEqual({
      embedded: 0,
      failed: 6,
      stoppedEarly: true,
      lastError: 'ECONNREFUSED',
    });
    expect(sidecar.embedImage).toHaveBeenCalledTimes(3);
  });

  test('a file that keeps failing locally is set aside until it changes', async () => {
    thumbPath.mockResolvedValue(null);
    const clip = index();
    const one = files.slice(0, 1);

    for (let round = 0; round < 3; round++) {
      expect((await clip.backfill(one, { pauseMs: 0 })).failed).toBe(1);
    }
    expect(await clip.backfill(one, { pauseMs: 0 })).toEqual({
      embedded: 0,
      failed: 0,
      stoppedEarly: false,
    });
    expect(thumbPath).toHaveBeenCalledTimes(3);

    // A changed file gets a fresh set of attempts.
    fs.writeFileSync(path.join(dir, 'a.jpg'), 'a re-downloaded, longer body');
    expect((await clip.backfill(one, { pauseMs: 0 })).failed).toBe(1);
    expect(thumbPath).toHaveBeenCalledTimes(4);
  });

  test('prune drops vectors for files that are gone', async () => {
    const clip = index();
    await clip.backfill(files, { pauseMs: 0 });

    expect(clip.prune(files.slice(0, 2))).toBe(1);
    expect(clip.status(files)).toEqual({ total: 3, embedded: 2 });
    expect(store.rows.size).toBe(2);
  });

  test('search ranks by similarity and drops results near the median', async () => {
    const clip = index();
    // a: strong match, c: weak match, the rest orthogonal to the query (axis 0).
    const vectors = {
      'a.jpg': vec(0, 0.9),
      'b.mp4': vec(1),
      'c.jpg': vec(0, 0.5),
      'd.jpg': vec(3),
      'e.jpg': vec(4),
    };
    const more = [
      ...files,
      { url: '/media-files/d.jpg', type: 'image' },
      { url: '/media-files/e.jpg', type: 'image' },
    ];
    for (const f of more.slice(3)) fs.writeFileSync(path.join(dir, f.url.split('/').pop()), f.url);
    sidecar.embedImage.mockImplementation(async (buf) => ({
      ok: true,
      embedding: vectors[buf.toString()],
    }));
    await clip.backfill(more, { pauseMs: 0 });

    const result = await clip.search('anything', more);

    expect(result.ok).toBe(true);
    expect(result.results.map((r) => r.file.url)).toEqual([
      '/media-files/a.jpg',
      '/media-files/c.jpg',
    ]);
    expect(result.results[0].score).toBeCloseTo(0.9, 5);
    expect(result.results.every((r) => r.score >= result.median + MIN_MARGIN_OVER_MEDIAN)).toBe(
      true,
    );
  });

  test('search only considers the files it is given (callers apply vault and filters first)', async () => {
    const clip = index();
    await clip.backfill(files, { pauseMs: 0 });

    const result = await clip.search('anything', files.slice(1));

    expect(result.results.map((r) => r.file.url)).not.toContain('/media-files/a.jpg');
  });

  test('search returns every match, as callers filter before they cap', async () => {
    const clip = index();
    const name = (i) => `many-${i}.jpg`;
    const many = Array.from({ length: 2 * MAX_RESULTS + 3 }, (_, i) => ({
      url: `/media-files/${name(i)}`,
      type: 'image',
    }));
    for (let i = 0; i < many.length; i++) fs.writeFileSync(path.join(dir, name(i)), name(i));
    const isMatch = (i) => i <= MAX_RESULTS;
    sidecar.embedImage.mockImplementation(async (buf) => ({
      ok: true,
      embedding: isMatch(Number(/\d+/.exec(buf.toString())[0])) ? vec(0, 0.9) : vec(1),
    }));
    await clip.backfill(many, { pauseMs: 0, batchSize: 1 });

    expect((await clip.search('anything', many)).results).toHaveLength(MAX_RESULTS + 1);
  });

  test('search surfaces a sidecar failure', async () => {
    sidecar.embedText.mockResolvedValue({ ok: false, error: 'tagger_not_ready' });
    await expect(index().search('x', files)).resolves.toEqual({
      ok: false,
      error: 'tagger_not_ready',
    });
  });

  test('a backfill round prunes, embeds and logs a summary only when something changed', async () => {
    const clip = index();
    const logger = { info: mock(), warn: mock() };
    await clip.backfill(files, { pauseMs: 0 });

    // c.jpg is gone and d.jpg is new.
    fs.writeFileSync(path.join(dir, 'd.jpg'), 'd');
    const now = [files[0], files[1], { url: '/media-files/d.jpg', type: 'image' }];
    sidecar.embedImage.mockResolvedValue({ ok: true, embedding: vec(3) });
    const result = await runBackfillRound(clip, now, { logger, pauseMs: 0 });

    expect(result).toEqual({ embedded: 1, failed: 0, pruned: 1, stoppedEarly: false });
    expect(logger.info).toHaveBeenCalledWith(
      'clip search: embedded 1, failed 0, pruned 1 (3/3 files embedded)',
    );

    logger.info.mockClear();
    await runBackfillRound(clip, now, { logger, pauseMs: 0 });
    expect(logger.info).not.toHaveBeenCalled();
  });

  test('a round that stops early on failures warns instead', async () => {
    sidecar.embedImage.mockResolvedValue({ ok: false, error: 'tagger_not_ready' });
    const logger = { info: mock(), warn: mock() };

    await runBackfillRound(index(), files, { logger, pauseMs: 0, maxConsecutiveFailures: 2 });

    expect(logger.warn).toHaveBeenCalledWith(
      'clip search: stopped after 2 failures in a row (last: tagger_not_ready); embedded 0, pruned 0 (0/3 files embedded)',
    );
  });

  describe('similar (find more like this)', () => {
    // The source a.jpg sits on axis 0. b is a near neighbour, c a weak one,
    // d and e are unrelated.
    const vectors = {
      'a.jpg': vec(0),
      'b.mp4': vec(0, 0.9),
      'c.jpg': vec(0, 0.2),
      'd.jpg': vec(3),
      'e.jpg': vec(4),
    };
    const more = [
      ...files,
      { url: '/media-files/d.jpg', type: 'image' },
      { url: '/media-files/e.jpg', type: 'image' },
    ];

    async function embedded() {
      for (const f of more.slice(3))
        fs.writeFileSync(path.join(dir, f.url.split('/').pop()), f.url);
      sidecar.embedImage.mockImplementation(async (buf) => ({
        ok: true,
        embedding: vectors[buf.toString()],
      }));
      const clip = index();
      await clip.backfill(more, { pauseMs: 0 });
      return clip;
    }

    test('ranks other files by their stored vectors, leaving out the source and the noise', async () => {
      const clip = await embedded();
      const result = clip.similar('/media-files/a.jpg', more);

      expect(result.ok).toBe(true);
      expect(result.results.map((r) => r.file.url)).toEqual(['/media-files/b.mp4']);
      expect(result.results[0].score).toBeCloseTo(0.9, 5);
      expect(result.considered).toBe(4);
      expect(
        result.results.every((r) => r.score >= result.median + SIMILAR_MARGIN_OVER_MEDIAN),
      ).toBe(true);
      // No sidecar call: the query is a vector the index already holds.
      expect(sidecar.embedText).not.toHaveBeenCalled();
    });

    test('only considers the files it is given', async () => {
      const clip = await embedded();
      const result = clip.similar(
        '/media-files/a.jpg',
        more.filter((f) => f.url !== '/media-files/b.mp4'),
      );
      expect(result.results.map((r) => r.file.url)).not.toContain('/media-files/b.mp4');
    });

    test('reports a source with no vector yet as not indexed', async () => {
      const clip = await embedded();
      expect(clip.similar('/media-files/new.jpg', more)).toEqual({
        ok: false,
        error: 'not_indexed',
      });
    });

    test('reports a source changed since it was embedded as not indexed', async () => {
      const clip = await embedded();
      fs.writeFileSync(path.join(dir, 'a.jpg'), 'edited and longer');
      expect(clip.similar('/media-files/a.jpg', more)).toEqual({ ok: false, error: 'not_indexed' });
    });
  });

  test('vectorFor returns the stored vector, or null', async () => {
    const clip = index();
    await clip.backfill(files, { pauseMs: 0 });
    expect(Array.from(clip.vectorFor('/media-files/a.jpg'))).toEqual(Array.from(vec(0)));
    expect(clip.vectorFor('/media-files/missing.jpg')).toBe(null);
  });

  test('embedQuery shapes the query like a grid thumbnail before embedding it', async () => {
    const sharp = require('sharp');
    const queryPath = path.join(dir, 'query.png');
    await sharp({ create: { width: 900, height: 300, channels: 3, background: 'red' } })
      .png()
      .toFile(queryPath);
    let sent;
    sidecar.embedImage.mockImplementation(async (buf) => {
      sent = await sharp(buf).metadata();
      return { ok: true, embedding: vec(5) };
    });

    const result = await index().embedQuery(queryPath);

    expect(result.ok).toBe(true);
    expect(Array.from(result.embedding)).toEqual(Array.from(vec(5)));
    // 480x480 cover crop as JPEG, the same as the stored library vectors.
    expect({ format: sent.format, width: sent.width, height: sent.height }).toEqual({
      format: 'jpeg',
      width: 480,
      height: 480,
    });
  });
});
