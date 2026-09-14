'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

describe('dedupScanner', () => {
    let mediaDir;
    let dataDir;
    let origEnv;
    let dedupScanner;

    beforeEach(async () => {
        origEnv = { ...process.env };
        mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dedup-media-'));
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dedup-data-'));
        process.env.ROLLCALL_MEDIA_DIR = mediaDir;
        process.env.ROLLCALL_DATA_DIR = dataDir;
        jest.resetModules();
        dedupScanner = require('../lib/dedupScanner');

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
                    const v = reversed
                        ? 255 - Math.floor((x / size) * 255)
                        : Math.floor((x / size) * 255);
                    const i = (y * size + x) * 3;
                    buf[i] = v;
                    buf[i + 1] = v;
                    buf[i + 2] = v;
                }
            }
            return buf;
        }
        const raw = { raw: { width: size, height: size, channels: 3 } };
        await sharp(gradientBuffer(false), raw).jpeg().toFile(path.join(mediaDir, 'a.jpg'));
        await sharp(gradientBuffer(false), raw).jpeg().toFile(path.join(mediaDir, 'b.jpg'));
        await sharp(gradientBuffer(true), raw).jpeg().toFile(path.join(mediaDir, 'c.jpg'));
    });

    afterEach(() => {
        process.env = origEnv;
        fs.rmSync(mediaDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    test('hammingDistance is 0 for identical hashes and counts differing bits otherwise', () => {
        expect(dedupScanner.hammingDistance('00ff', '00ff')).toBe(0);
        expect(dedupScanner.hammingDistance('0000', '000f')).toBe(4);
        expect(dedupScanner.hammingDistance(null, '0000')).toBe(Infinity);
    });

    test('groups visually-identical images together and leaves a distinct one out', async () => {
        const files = [
            { url: '/media-files/a.jpg', type: 'image' },
            { url: '/media-files/b.jpg', type: 'image' },
            { url: '/media-files/c.jpg', type: 'image' },
        ];
        const groups = await dedupScanner.scanAndGroup(mediaDir, files);
        expect(groups.length).toBe(1);
        const urls = groups[0].files.map((f) => f.url).sort();
        expect(urls).toEqual(['/media-files/a.jpg', '/media-files/b.jpg']);
        // a.jpg and b.jpg are byte-identical images, so each one's closest match
        // in the group is 100%, not merely "close enough to pass threshold".
        for (const file of groups[0].files) {
            expect(file.similarity).toBe(100);
        }
    });

    test('groups only files with the same full content hash', () => {
        const files = [
            { url: '/media-files/a.jpg', type: 'image', phash: '0000', sha256: 'same' },
            { url: '/media-files/b.jpg', type: 'image', phash: '0001', sha256: 'same' },
            // It is visually very close to a.jpg/b.jpg but has different content.
            { url: '/media-files/c.jpg', type: 'image', phash: '0000', sha256: 'different' },
        ];

        const forward = dedupScanner._private.groupHashedFiles(files);
        const reversed = dedupScanner._private.groupHashedFiles([...files].reverse());

        expect(forward).toHaveLength(1);
        expect(forward[0].files.map((file) => file.url)).toEqual([
            '/media-files/a.jpg',
            '/media-files/b.jpg',
        ]);
        expect(reversed).toEqual(forward);
        expect(forward[0].files.every((file) => file.matchType === 'exact')).toBe(true);
    });

    test('caches hashes to disk and skips rehashing an unchanged file on a second scan', async () => {
        const files = [
            { url: '/media-files/a.jpg', type: 'image' },
            { url: '/media-files/b.jpg', type: 'image' },
        ];
        await dedupScanner.scanAndGroup(mediaDir, files);
        expect(fs.existsSync(dedupScanner.HASH_FILE)).toBe(true);
        const before = JSON.parse(fs.readFileSync(dedupScanner.HASH_FILE, 'utf8'));

        const groups = await dedupScanner.scanAndGroup(mediaDir, files);
        const after = JSON.parse(fs.readFileSync(dedupScanner.HASH_FILE, 'utf8'));

        expect(groups.length).toBe(1);
        expect(after['a.jpg'].mtimeMs).toBe(before['a.jpg'].mtimeMs);
        expect(after['a.jpg'].phash).toBe(before['a.jpg'].phash);
    });

    test('drops cache entries for files no longer present in the scan', async () => {
        await dedupScanner.scanAndGroup(mediaDir, [
            { url: '/media-files/a.jpg', type: 'image' },
            { url: '/media-files/c.jpg', type: 'image' },
        ]);
        await dedupScanner.scanAndGroup(mediaDir, [{ url: '/media-files/a.jpg', type: 'image' }]);
        const cache = JSON.parse(fs.readFileSync(dedupScanner.HASH_FILE, 'utf8'));
        expect(Object.keys(cache)).toEqual(['a.jpg']);
    });

    test('does not cache a failed hash, so a transient failure is retried next scan', async () => {
        // A file scanMediaDir() saw but that fails to hash (corrupt, unreadable,
        // missing ffmpeg for a video) must not poison the cache with a null
        // entry keyed to its current mtime — that would look "fresh" forever
        // and the file would never be retried once whatever broke is fixed.
        fs.writeFileSync(path.join(mediaDir, 'broken.jpg'), 'not a real jpeg');
        const files = [{ url: '/media-files/broken.jpg', type: 'image' }];

        const groups = await dedupScanner.scanAndGroup(mediaDir, files);
        expect(groups).toEqual([]);

        const cache = JSON.parse(fs.readFileSync(dedupScanner.HASH_FILE, 'utf8'));
        expect(cache['broken.jpg']).toBeUndefined();
    });

    test('reports skipped files and scan progress accurately', async () => {
        fs.writeFileSync(path.join(mediaDir, 'broken.jpg'), 'not a real jpeg');
        const progress = [];
        const report = await dedupScanner.scanWithReport(
            mediaDir,
            [
                { url: '/media-files/a.jpg', type: 'image' },
                { url: '/media-files/broken.jpg', type: 'image' },
            ],
            undefined,
            { onProgress: (state) => progress.push(state) },
        );

        expect(report).toMatchObject({ total: 2, hashed: 1, skipped: 1 });
        expect(report.failedUrls).toEqual(['/media-files/broken.jpg']);
        expect(progress.at(-1)).toEqual({ processed: 2, total: 2, hashed: 1, skipped: 1 });
    });

    test('persists a completed report until the media set changes', async () => {
        const files = [
            { url: '/media-files/a.jpg', type: 'image' },
            { url: '/media-files/b.jpg', type: 'image' },
        ];
        const report = await dedupScanner.scanWithReport(mediaDir, files);
        dedupScanner.saveScanReport(report);

        expect(dedupScanner.loadScanReport(mediaDir, files)).toMatchObject({
            total: 2,
            hashed: 2,
            skipped: 0,
            groups: report.groups,
        });

        await sharp({
            create: { width: 32, height: 32, channels: 3, background: { r: 0, g: 0, b: 0 } },
        })
            .jpeg()
            .toFile(path.join(mediaDir, 'a.jpg'));
        const changedAt = new Date(Date.now() + 5000);
        fs.utimesSync(path.join(mediaDir, 'a.jpg'), changedAt, changedAt);
        expect(dedupScanner.loadScanReport(mediaDir, files)).toBeNull();
    });

    test('returns no groups when nothing matches', async () => {
        const groups = await dedupScanner.scanAndGroup(mediaDir, [
            { url: '/media-files/c.jpg', type: 'image' },
        ]);
        expect(groups).toEqual([]);
    });
});
