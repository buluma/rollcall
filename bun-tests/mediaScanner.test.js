'use strict';

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createRequire } from 'node:module';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEDIA_EXTS } from '../lib/mediaScanner.js';
let scanMediaDir;

const require = createRequire(import.meta.url);

describe('mediaScanner.scanMediaDir', () => {
  let dir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-data-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    for (const modulePath of [
      '../lib/mediaScanner',
      '../lib/mediaMeta',
      '../lib/sqliteStore',
      '../lib/config',
    ])
      delete require.cache[require.resolve(modulePath)];
    ({ scanMediaDir } = require('../lib/mediaScanner'));
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    for (const modulePath of [
      '../lib/mediaScanner',
      '../lib/mediaMeta',
      '../lib/sqliteStore',
      '../lib/config',
    ])
      delete require.cache[require.resolve(modulePath)];
  });

  function touch(name, mtime) {
    const full = path.join(dir, name);
    fs.writeFileSync(full, 'bytes');
    fs.utimesSync(full, mtime, mtime);
  }

  test('sorts newest-first by mtime, not filename/readdir order', () => {
    const now = Date.now() / 1000;
    touch('a-oldest.jpg', now - 300);
    touch('c-newest.jpg', now);
    touch('b-middle.jpg', now - 150);

    const results = [];
    scanMediaDir(dir, dir, results);

    expect(results.map((result) => result.url)).toEqual([
      '/media-files/c-newest.jpg',
      '/media-files/b-middle.jpg',
      '/media-files/a-oldest.jpg',
    ]);
  });

  test('sorts newest-first across subdirectories too', () => {
    fs.mkdirSync(path.join(dir, 'sub'));
    const now = Date.now() / 1000;
    touch('top-old.jpg', now - 100);
    const subFull = path.join(dir, 'sub', 'sub-new.jpg');
    fs.writeFileSync(subFull, 'bytes');
    fs.utimesSync(subFull, now, now);

    const results = [];
    scanMediaDir(dir, dir, results);

    expect(results.map((result) => result.url)).toEqual([
      '/media-files/sub/sub-new.jpg',
      '/media-files/top-old.jpg',
    ]);
  });

  test('returns public media fields and provenance, without leaked internal fields', () => {
    touch('photo.jpg', Date.now() / 1000);
    const results = [];
    scanMediaDir(dir, dir, results);
    expect(results).toEqual([
      {
        url: '/media-files/photo.jpg',
        type: 'image',
        size: 5,
        provenance: expect.objectContaining({ arrivedAt: null, arrivalBasis: 'unknown' }),
      },
    ]);
  });

  test('filters by known extension and skips dot-directories', () => {
    touch('video.mp4', Date.now() / 1000);
    touch('notes.txt', Date.now() / 1000);
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'inside.jpg'), 'bytes');

    const results = [];
    scanMediaDir(dir, dir, results);

    expect(results.map((result) => result.url)).toEqual(['/media-files/video.mp4']);
    expect(results[0].type).toBe('video');
  });

  // RC-59: callers that delete records for unseen files need to know when
  // the walk could not see everything.
  test('returns true when every directory was read', () => {
    touch('photo.jpg', Date.now() / 1000);
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'deep.jpg'), 'bytes');

    expect(scanMediaDir(dir, dir, [])).toBe(true);
  });

  test('returns false, still listing what it could read, when a subdirectory is unreadable', () => {
    touch('photo.jpg', Date.now() / 1000);
    const locked = path.join(dir, 'locked');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'deep.jpg'), 'bytes');
    // A deterministic EACCES rather than chmod(0o000), which root reads past.
    const realReaddirSync = fs.readdirSync;
    const spy = spyOn(fs, 'readdirSync').mockImplementation((target, ...rest) => {
      if (target === locked) {
        const err = new Error('EACCES: permission denied, scandir');
        err.code = 'EACCES';
        throw err;
      }
      return realReaddirSync(target, ...rest);
    });
    try {
      const results = [];
      expect(scanMediaDir(dir, dir, results)).toBe(false);
      expect(results.map((result) => result.url)).toEqual(['/media-files/photo.jpg']);
    } finally {
      spy.mockRestore();
    }
  });

  test('returns false for a missing media root', () => {
    const results = [];
    expect(scanMediaDir(path.join(dir, 'missing'), path.join(dir, 'missing'), results)).toBe(false);
    expect(results).toEqual([]);
  });

  test('MEDIA_EXTS maps every supported extension to image or video', () => {
    for (const kind of MEDIA_EXTS.values()) {
      expect(['image', 'video']).toContain(kind);
    }
  });
});

describe('mediaScanner metadata merge', () => {
  let mediaDir;
  let dataDir;
  let origEnv;

  function clearConfigModules() {
    for (const modulePath of [
      '../lib/mediaScanner',
      '../lib/mediaMeta',
      '../lib/sqliteStore',
      '../lib/config',
    ]) {
      delete require.cache[require.resolve(modulePath)];
    }
  }

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-data-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    clearConfigModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    clearConfigModules();
  });

  test('sorts by stored createdAt and exposes public metadata fields', () => {
    const mediaMeta = require('../lib/mediaMeta');
    const { scanMediaDir: scanWithMetadata } = require('../lib/mediaScanner');
    const oldPost = path.join(mediaDir, 'old-post.mp4');
    const now = Date.now() / 1000;
    fs.writeFileSync(oldPost, 'bytes');
    fs.utimesSync(oldPost, now, now);
    mediaMeta.setMediaMeta('old-post.mp4', {
      createdAt: now - 100000,
      author: 'Alice',
      authorHandle: '@alice',
      authorAvatarUrl: '/api/media/media-thumbs/a.jpg',
      coverUrl: '/api/media/media-thumbs/a-cover.jpg',
      description: 'a caption',
      stats: { likes: 5, plays: 10, shares: 1, comments: 2, downloads: 0, collects: 0 },
    });

    const freshNoMeta = path.join(mediaDir, 'fresh-nometa.jpg');
    fs.writeFileSync(freshNoMeta, 'bytes');
    fs.utimesSync(freshNoMeta, now - 1, now - 1);
    const results = [];
    scanWithMetadata(mediaDir, mediaDir, results);

    expect(results.map((result) => result.url)).toEqual([
      '/media-files/fresh-nometa.jpg',
      '/media-files/old-post.mp4',
    ]);
    expect(results.find((result) => result.url.endsWith('old-post.mp4'))).toMatchObject({
      createdAt: now - 100000,
      author: { name: 'Alice', handle: '@alice', avatarUrl: '/api/media/media-thumbs/a.jpg' },
      coverUrl: '/api/media/media-thumbs/a-cover.jpg',
      description: 'a caption',
      stats: { likes: 5, plays: 10, shares: 1, comments: 2, downloads: 0, collects: 0 },
    });
    expect(results.find((result) => result.url.endsWith('fresh-nometa.jpg'))).toEqual({
      url: '/media-files/fresh-nometa.jpg',
      type: 'image',
      size: 5,
      provenance: expect.objectContaining({ arrivedAt: null, arrivalBasis: 'unknown' }),
    });
  });
});
