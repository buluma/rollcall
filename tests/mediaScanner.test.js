'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanMediaDir, MEDIA_EXTS } = require('../lib/mediaScanner');

describe('mediaScanner.scanMediaDir', () => {
    let dir;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-scanner-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function touch(name, mtime) {
        const full = path.join(dir, name);
        fs.writeFileSync(full, 'bytes');
        // Explicit, well-separated mtimes — writing files in a tight loop
        // can land within the same filesystem-timestamp granularity,
        // which would make an ordering assertion flaky.
        fs.utimesSync(full, mtime, mtime);
    }

    test('sorts newest-first by mtime, not filename/readdir order', () => {
        const now = Date.now() / 1000;
        // Filenames deliberately out of chronological order, so a pass
        // driven by filename or readdir order (alphabetical on most
        // filesystems) wouldn't produce the same result as mtime order.
        touch('a-oldest.jpg', now - 300);
        touch('c-newest.jpg', now);
        touch('b-middle.jpg', now - 150);

        const results = [];
        scanMediaDir(dir, dir, results);

        expect(results.map((r) => r.url)).toEqual([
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

        expect(results.map((r) => r.url)).toEqual([
            '/media-files/sub/sub-new.jpg',
            '/media-files/top-old.jpg',
        ]);
    });

    test('only returns {url, type} — no leaked internal fields (e.g. mtimeMs)', () => {
        touch('photo.jpg', Date.now() / 1000);
        const results = [];
        scanMediaDir(dir, dir, results);
        expect(results).toEqual([{ url: '/media-files/photo.jpg', type: 'image' }]);
    });

    test('filters by known extension and skips dot-directories (e.g. .git)', () => {
        touch('video.mp4', Date.now() / 1000);
        touch('notes.txt', Date.now() / 1000);
        fs.mkdirSync(path.join(dir, '.git'));
        fs.writeFileSync(path.join(dir, '.git', 'inside.jpg'), 'bytes');

        const results = [];
        scanMediaDir(dir, dir, results);

        expect(results.map((r) => r.url)).toEqual(['/media-files/video.mp4']);
        expect(results[0].type).toBe('video');
    });

    test('MEDIA_EXTS maps every supported extension to image or video', () => {
        for (const kind of MEDIA_EXTS.values()) {
            expect(['image', 'video']).toContain(kind);
        }
    });
});
