import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createRequire } from 'node:module';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const resilientDownloader = require('../lib/resilientDownloader');
const originalDownloadToFile = resilientDownloader.downloadToFile;
const downloadToFile = mock();

function clearConfigModules() {
  for (const modulePath of ['../lib/mediaMeta', '../lib/sqliteStore', '../lib/config']) {
    delete require.cache[require.resolve(modulePath)];
  }
}

describe('mediaMeta', () => {
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-mm-data-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    clearConfigModules();
    downloadToFile.mockClear();
    resilientDownloader.downloadToFile = downloadToFile;
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    clearConfigModules();
    resilientDownloader.downloadToFile = originalDownloadToFile;
  });

  test('getAllMediaMeta() returns {} when no store file exists yet', () => {
    const mediaMeta = require('../lib/mediaMeta');
    expect(mediaMeta.getAllMediaMeta()).toEqual({});
  });

  test('setMediaMeta() persists and merges rather than replacing wholesale', () => {
    const mediaMeta = require('../lib/mediaMeta');
    mediaMeta.setMediaMeta('clip.mp4', { author: 'Alice', createdAt: 100 });
    mediaMeta.setMediaMeta('clip.mp4', { description: 'hello' });

    const meta = mediaMeta.getMediaMeta('clip.mp4');
    expect(meta).toEqual({ author: 'Alice', createdAt: 100, description: 'hello' });

    // Persisted to disk, not just in-memory — a fresh require (simulating
    // a new process) sees it too.
    clearConfigModules();
    const reloaded = require('../lib/mediaMeta');
    expect(reloaded.getMediaMeta('clip.mp4')).toEqual(meta);
  });

  test('getMediaMeta() returns null for an unknown file', () => {
    const mediaMeta = require('../lib/mediaMeta');
    expect(mediaMeta.getMediaMeta('never-downloaded.mp4')).toBeNull();
  });

  test('downloadThumb() downloads and returns a served URL, null on failure or missing source', async () => {
    const { downloadToFile } = require('../lib/resilientDownloader');
    const mediaMeta = require('../lib/mediaMeta');

    downloadToFile.mockResolvedValueOnce({ ok: true });
    const url = await mediaMeta.downloadThumb('https://cdn.example/cover.jpg', 'a-cover.jpg');
    expect(url).toBe('/api/media/media-thumbs/a-cover.jpg');
    expect(downloadToFile).toHaveBeenCalledWith(
      [{ url: 'https://cdn.example/cover.jpg' }],
      expect.stringContaining('a-cover.jpg'),
    );

    expect(await mediaMeta.downloadThumb(null, 'b-cover.jpg')).toBeNull();

    downloadToFile.mockRejectedValueOnce(new Error('network'));
    expect(await mediaMeta.downloadThumb('https://cdn.example/x.jpg', 'c-cover.jpg')).toBeNull();
  });

  test('deleteMediaMeta() removes the record and its thumbnail files, no-ops for an unknown file', () => {
    const mediaMeta = require('../lib/mediaMeta');

    fs.mkdirSync(mediaMeta.THUMBS_DIR, { recursive: true });
    fs.writeFileSync(path.join(mediaMeta.THUMBS_DIR, 'clip-cover.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaMeta.THUMBS_DIR, 'clip-avatar.jpg'), 'bytes');

    mediaMeta.setMediaMeta('clip.mp4', {
      author: 'Alice',
      coverUrl: '/api/media/media-thumbs/clip-cover.jpg',
      authorAvatarUrl: '/api/media/media-thumbs/clip-avatar.jpg',
    });

    const removed = mediaMeta.deleteMediaMeta('clip.mp4');
    expect(removed.author).toBe('Alice');
    expect(mediaMeta.getMediaMeta('clip.mp4')).toBeNull();
    expect(fs.existsSync(path.join(mediaMeta.THUMBS_DIR, 'clip-cover.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(mediaMeta.THUMBS_DIR, 'clip-avatar.jpg'))).toBe(false);

    expect(mediaMeta.deleteMediaMeta('never-downloaded.mp4')).toBeNull();
  });

  test('excludeVideoId() extracts the id from a video or photo-post URL, ignores anything else', () => {
    const mediaMeta = require('../lib/mediaMeta');

    expect(mediaMeta.excludeVideoId('https://www.tiktok.com/@alice/video/111')).toBe('111');
    expect(mediaMeta.excludeVideoId('https://www.tiktok.com/@alice/photo/222')).toBe('222');
    // No id to find — not an error, just nothing excluded.
    expect(mediaMeta.excludeVideoId('https://vt.tiktok.com/x')).toBeNull();
    expect(mediaMeta.excludeVideoId(null)).toBeNull();

    expect(mediaMeta.getExcludedVideoIds().sort()).toEqual(['111', '222']);
  });

  test('excludeVideoId() is idempotent — excluding the same id twice does not duplicate it', () => {
    const mediaMeta = require('../lib/mediaMeta');
    mediaMeta.excludeVideoId('https://www.tiktok.com/@alice/video/111');
    mediaMeta.excludeVideoId('https://www.tiktok.com/@alice/video/111');
    expect(mediaMeta.getExcludedVideoIds()).toEqual(['111']);
  });

  test('isVideoIdExcluded() reflects current state', () => {
    const mediaMeta = require('../lib/mediaMeta');
    expect(mediaMeta.isVideoIdExcluded('111')).toBe(false);
    mediaMeta.excludeVideoId('https://www.tiktok.com/@alice/video/111');
    expect(mediaMeta.isVideoIdExcluded('111')).toBe(true);
    expect(mediaMeta.isVideoIdExcluded(null)).toBe(false);
  });

  test('exclusions persist to disk', () => {
    const mediaMeta = require('../lib/mediaMeta');
    mediaMeta.excludeVideoId('https://www.tiktok.com/@alice/video/111');

    clearConfigModules();
    const reloaded = require('../lib/mediaMeta');
    expect(reloaded.getExcludedVideoIds()).toEqual(['111']);
  });

  test("deleteMediaMeta() permanently excludes the deleted file's video id, so a future auto-download run skips it", () => {
    const mediaMeta = require('../lib/mediaMeta');
    mediaMeta.setMediaMeta('clip.mp4', {
      sourceUrl: 'https://www.tiktok.com/@alice/video/111',
    });

    mediaMeta.deleteMediaMeta('clip.mp4');

    expect(mediaMeta.getExcludedVideoIds()).toEqual(['111']);
    expect(mediaMeta.isVideoIdExcluded('111')).toBe(true);
  });

  test('deleteMediaMeta() is a no-op on the excluded list for a file with no resolvable sourceUrl', () => {
    const mediaMeta = require('../lib/mediaMeta');
    // No sourceUrl at all (manually-added media).
    mediaMeta.setMediaMeta('hand-added.mp4', { author: 'Bob' });
    mediaMeta.deleteMediaMeta('hand-added.mp4');
    expect(mediaMeta.getExcludedVideoIds()).toEqual([]);
  });

  test('getRefreshCandidates() only returns files with a sourceUrl, oldest metaFetchedAt first, respecting limit', () => {
    const mediaMeta = require('../lib/mediaMeta');

    mediaMeta.setMediaMeta('no-source.mp4', {}); // never downloaded via /tiktok/download
    mediaMeta.setMediaMeta('never-refreshed.mp4', { sourceUrl: 'https://tiktok.com/a' }); // no metaFetchedAt yet
    mediaMeta.setMediaMeta('recently-refreshed.mp4', {
      sourceUrl: 'https://tiktok.com/b',
      metaFetchedAt: 200,
    });
    mediaMeta.setMediaMeta('stale.mp4', {
      sourceUrl: 'https://tiktok.com/c',
      metaFetchedAt: 100,
    });

    expect(mediaMeta.getRefreshCandidates(10)).toEqual([
      { relPath: 'never-refreshed.mp4', sourceUrl: 'https://tiktok.com/a' },
      { relPath: 'stale.mp4', sourceUrl: 'https://tiktok.com/c' },
      { relPath: 'recently-refreshed.mp4', sourceUrl: 'https://tiktok.com/b' },
    ]);
    expect(mediaMeta.getRefreshCandidates(1)).toEqual([
      { relPath: 'never-refreshed.mp4', sourceUrl: 'https://tiktok.com/a' },
    ]);
  });

  // The refresh cron was stuck on the same 20 dead posts for weeks: a failed
  // refresh never moved them back in line. A failed attempt now counts too.
  test('getRefreshCandidates() puts files tried and failed recently behind older ones', () => {
    const mediaMeta = require('../lib/mediaMeta');
    mediaMeta.setMediaMeta('dead.mp4', {
      sourceUrl: 'https://tiktok.com/dead',
      metaAttemptedAt: 500,
    });
    mediaMeta.setMediaMeta('ok-long-ago.mp4', {
      sourceUrl: 'https://tiktok.com/old',
      metaFetchedAt: 100,
    });
    mediaMeta.setMediaMeta('dead-then-ok.mp4', {
      sourceUrl: 'https://tiktok.com/x',
      metaAttemptedAt: 50,
      metaFetchedAt: 300,
    });

    expect(mediaMeta.getRefreshCandidates(10).map((c) => c.relPath)).toEqual([
      'ok-long-ago.mp4',
      'dead-then-ok.mp4',
      'dead.mp4',
    ]);
  });
});

// Split out from the main describe: this one mocks fs itself, so it can't
// share the real-filesystem setup above.
describe('mediaMeta writes the SQLite store durably', () => {
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-mm-atomic-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    clearConfigModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    clearConfigModules();
  });

  test('stores metadata in rollcall.sqlite', () => {
    const mediaMeta = require('../lib/mediaMeta');
    mediaMeta.setMediaMeta('clip.mp4', { author: 'Alice' });

    expect(fs.existsSync(path.join(dataDir, 'rollcall.sqlite'))).toBe(true);
    expect(require('../lib/sqliteStore').read('media-meta')).toEqual({
      'clip.mp4': { author: 'Alice' },
    });
  });

  test('reads the previous contents after a fresh module reload', () => {
    const mediaMeta = require('../lib/mediaMeta');
    mediaMeta.setMediaMeta('clip.mp4', { author: 'Alice' });
    expect(mediaMeta.getAllMediaMeta()).toEqual({ 'clip.mp4': { author: 'Alice' } });
  });
  test('records arrival independently of the media date and preserves it through refresh', () => {
    const meta = require('../lib/mediaMeta');
    meta.setMediaMeta('new.mp4', { createdAt: 100 });
    const original = meta.recordImport('new.mp4', {
      method: 'download',
      arrivedAt: 200,
      importJobId: 'batch-1',
      sourceUrl: 'https://www.tiktok.com/@alice/video/123',
      sourceAccount: '@alice',
    });
    meta.setMediaMeta('new.mp4', { description: 'refreshed' });
    meta.recordImport('new.mp4', { method: 'download', arrivedAt: 300, importJobId: 'batch-2' });
    expect(meta.getMediaMeta('new.mp4').createdAt).toBe(100);
    expect(meta.getMediaMeta('new.mp4').provenance).toEqual(original);
    expect(meta.applyMediaMeta({}, meta.getMediaMeta('new.mp4')).provenance).toEqual(original);
  });

  test('establishes an unknown legacy baseline and timestamps only subsequent discovery', () => {
    const meta = require('../lib/mediaMeta');
    meta.setMediaMeta('legacy.mp4', { createdAt: 100, sourceUrl: 'https://example.test/post' });
    const baseline = meta.recordDiscoveredMedia(['legacy.mp4']);
    expect(baseline['legacy.mp4'].provenance).toMatchObject({
      arrivedAt: null,
      arrivalBasis: 'unknown',
      method: 'download',
    });
    const discovered = meta.recordDiscoveredMedia(['legacy.mp4', 'new.jpg']);
    expect(discovered['legacy.mp4'].provenance.arrivedAt).toBeNull();
    expect(discovered['new.jpg'].provenance).toMatchObject({
      method: 'filesystem',
      arrivalBasis: 'discovered',
    });
    expect(discovered['new.jpg'].provenance.arrivedAt).toBeGreaterThan(0);
    const imported = meta.recordImport('new.jpg', {
      method: 'upload',
      arrivedAt: 400,
      importJobId: 'upload-1',
      originalName: 'Photo.jpg',
    });
    expect(imported).toMatchObject({
      method: 'upload',
      arrivedAt: 400,
      arrivalBasis: 'imported',
      originalName: 'Photo.jpg',
    });
  });

  test('sources read as people say them', () => {
    const { sourceLabel } = require('../lib/mediaMeta');
    expect(sourceLabel('https://www.tiktok.com/@a/video/1')).toBe('TikTok');
    expect(sourceLabel('https://vm.tiktok.com/x')).toBe('TikTok');
    expect(sourceLabel('https://www.instagram.com/p/1')).toBe('instagram.com');
    expect(sourceLabel(null)).toBe('Uploaded');
    expect(sourceLabel('not a url')).toBe('Other source');
  });
});
