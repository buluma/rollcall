'use strict';

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createRequire } from 'node:module';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers';
import { MEDIA_EXTS } from '../lib/mediaScanner.js';
let scanMediaDir;
let listMediaDir;
let findMediaFiles;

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
    ({ scanMediaDir, listMediaDir, findMediaFiles } = require('../lib/mediaScanner'));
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

  // RC-134: listMediaDir() answers like scanMediaDir() but only re-reads
  // folders that changed.
  describe('findMediaFiles', () => {
    test('finds the files that a scan does, with their sizes, across batches', async () => {
      const names = Array.from({ length: 150 }, (_, i) => `many ${i}.jpg`);
      names.push(
        'clip é.MP4',
        'notes.txt',
        'sub/deep/one.webp',
        '.hidden/no.jpg',
        'sub/.no/no.jpg',
      );
      names.forEach((name, i) => {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), 'x'.repeat(i + 1));
      });
      const scanned = [];
      scanMediaDir(dir, dir, scanned);
      const found = await findMediaFiles(dir);
      const bySize = (a, b) => a.size - b.size;
      expect(found.toSorted(bySize)).toEqual(
        scanned
          .map(({ url, type, size }) => ({
            rel: decodeURIComponent(url.slice('/media-files/'.length)),
            type,
            size,
          }))
          .sort(bySize),
      );
      expect(found).toHaveLength(152);
    });

    test('leaves out what is hidden, gone or cannot be read', async () => {
      fs.writeFileSync(path.join(dir, 'here.jpg'), 'x');
      fs.writeFileSync(path.join(dir, '.hidden.jpg'), 'x');
      fs.writeFileSync(path.join(dir, 'gone.jpg'), 'x');
      const { stat } = fs.promises;
      const spy = spyOn(fs.promises, 'stat').mockImplementation(async (file) => {
        if (String(file).endsWith('gone.jpg')) throw new Error('ENOENT');
        return stat(file);
      });
      const found = await findMediaFiles(dir);
      spy.mockRestore();
      expect(found).toEqual([{ rel: 'here.jpg', type: 'image', size: 1 }]);
      expect(await findMediaFiles(path.join(dir, 'missing'))).toEqual([]);
    });

    test('lets other work go on in between', async () => {
      for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(dir, `${i}.jpg`), 'x');
      const order = [];
      const search = findMediaFiles(dir).then(() => order.push('found'));
      setImmediate(() => order.push('other'));
      await search;
      expect(order).toEqual(['other', 'found']);
    });
  });

  describe('listMediaDir', () => {
    const MINUTE = 60;
    let readdir;
    let clock;

    beforeEach(() => {
      fs.mkdirSync(path.join(dir, 'sub'));
      fs.mkdirSync(path.join(dir, 'sub', 'deep'));
      touch('top.jpg', ago(5));
      touch('sub/one.mp4', ago(3));
      touch('sub/deep/two words.png', ago(4));
      settle();
      readdir = spyOn(fs, 'readdirSync');
      clock = null;
    });
    afterEach(() => {
      readdir.mockRestore();
      clock?.mockRestore();
    });

    const ago = (minutes) => Date.now() / 1000 - minutes * MINUTE;
    // A folder touched a moment ago is never remembered, so age them all.
    function settle() {
      for (const name of ['', 'sub', 'sub/deep']) {
        fs.utimesSync(path.join(dir, name), ago(10), ago(10));
      }
    }
    function list() {
      const results = [];
      const complete = listMediaDir(dir, dir, results);
      return { complete, results, urls: results.map((file) => file.url) };
    }
    function scan() {
      const results = [];
      scanMediaDir(dir, dir, results);
      return results;
    }
    // The folders read by `run`, relative to the media directory.
    function foldersRead(run) {
      readdir.mockClear();
      run();
      return readdir.mock.calls.map(([target]) => path.relative(dir, target)).sort();
    }

    test('lists what a scan does, in the same order, without reading settled folders again', () => {
      const expected = scan();
      expect(list()).toMatchObject({ complete: true, results: expected });
      expect(foldersRead(list)).toEqual([]);
      expect(list()).toMatchObject({ complete: true, results: expected });
      expect(foldersRead(scan)).toEqual(['', 'sub', 'sub/deep']);
    });

    test('shows an added, removed, renamed or replaced file at once', () => {
      list();
      touch('sub/new.jpg', ago(1));
      expect(foldersRead(list)).toEqual(['sub']);
      expect(list().urls[0]).toBe('/media-files/sub/new.jpg');

      settle();
      list();
      fs.rmSync(path.join(dir, 'sub/new.jpg'));
      expect(list().urls).not.toContain('/media-files/sub/new.jpg');

      settle();
      list();
      fs.renameSync(path.join(dir, 'top.jpg'), path.join(dir, 'moved.jpg'));
      expect(list().urls).toContain('/media-files/moved.jpg');
      expect(list().urls).not.toContain('/media-files/top.jpg');

      settle();
      list();
      const replacement = path.join(dataDir, 'replacement');
      fs.writeFileSync(replacement, 'a longer body');
      fs.renameSync(replacement, path.join(dir, 'moved.jpg'));
      expect(list().results.find((file) => file.url.endsWith('moved.jpg')).size).toBe(13);
    });

    test('follows folders that appear and disappear', () => {
      list();
      fs.mkdirSync(path.join(dir, 'later'));
      touch('later/three.jpg', ago(1));
      expect(list().urls).toContain('/media-files/later/three.jpg');
      fs.rmSync(path.join(dir, 'sub'), { recursive: true });
      expect(list().urls).toEqual(['/media-files/later/three.jpg', '/media-files/top.jpg']);
    });

    test('keeps reading a folder until it and its files stop changing', () => {
      list();
      // Still being copied in: the folder changed when the file was created,
      // but later writes to it only change the file.
      fs.writeFileSync(path.join(dir, 'copying.mp4'), 'part');
      fs.utimesSync(dir, ago(10), ago(10));
      expect(list().results.find((file) => file.url.endsWith('copying.mp4')).size).toBe(4);
      fs.appendFileSync(path.join(dir, 'copying.mp4'), ' and the rest');
      expect(list().results.find((file) => file.url.endsWith('copying.mp4')).size).toBe(17);
    });

    test('a folder dated in the future is still remembered', () => {
      fs.utimesSync(dir, ago(-60), ago(-60));
      list();
      expect(foldersRead(list)).toEqual([]);
    });

    test('reads everything again after a minute, for files overwritten in place', () => {
      list();
      fs.writeFileSync(path.join(dir, 'top.jpg'), 'edited in place');
      fs.utimesSync(path.join(dir, 'top.jpg'), ago(5), ago(5));
      const start = Date.now();
      clock = spyOn(Date, 'now').mockImplementation(() => start + 61_000);
      expect(foldersRead(list)).toEqual(['', 'sub', 'sub/deep']);
      expect(list().results.find((file) => file.url.endsWith('top.jpg')).size).toBe(15);
    });

    test('does not remember a folder it could not read in full', () => {
      const real = fs.statSync;
      const broken = path.join(dir, 'sub', 'one.mp4');
      const stat = spyOn(fs, 'statSync').mockImplementation((target, ...rest) => {
        if (target === broken) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return real(target, ...rest);
      });
      try {
        expect(list()).toMatchObject({ complete: false });
        expect(list()).toMatchObject({ complete: false });
      } finally {
        stat.mockRestore();
      }
      expect(list()).toMatchObject({ complete: true });
      expect(list().urls).toContain('/media-files/sub/one.mp4');
    });

    test('reports a media root that went away, even right after listing it', () => {
      list();
      const away = `${dir}-away`;
      fs.renameSync(dir, away);
      try {
        expect(list()).toEqual({ complete: false, results: [], urls: [] });
      } finally {
        fs.renameSync(away, dir);
      }
      expect(list().urls).toHaveLength(3);
    });

    test('metadata changes show at once, and callers cannot change what is remembered', () => {
      const { results: before } = list();
      expect(() => (before[0].url = 'changed')).toThrow(TypeError);
      expect(() => (before[0].provenance.method = 'changed')).toThrow(TypeError);
      before.length = 0;
      require('../lib/mediaMeta').setMediaMeta('top.jpg', { description: 'new caption' });
      const { results } = list();
      expect(results).toHaveLength(3);
      expect(results.find((file) => file.url.endsWith('top.jpg')).description).toBe('new caption');
    });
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
