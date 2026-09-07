'use strict';

jest.mock('../lib/logger', () => ({
    custom: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
}));

describe('computePersonConfidence', () => {
    let computePersonConfidence;

    beforeAll(() => {
        ({ computePersonConfidence } = require('../lib/faceIndexer'));
    });

    test('returns 0 for a person with a single descriptor', () => {
        const person = { descriptors: [new Float32Array([0.1, 0.2, 0.3])] };
        expect(computePersonConfidence(person)).toBe(0);
    });

    test('returns 0 for a person with no descriptors', () => {
        const person = { descriptors: [] };
        expect(computePersonConfidence(person)).toBe(0);
    });

    test('returns 0 when two identical descriptors are compared', () => {
        const desc = new Float32Array([0, 0, 0, 0]);
        const person = { descriptors: [desc, desc] };
        expect(computePersonConfidence(person)).toBe(0);
    });

    test('returns positive value for two different descriptors', () => {
        const person = {
            descriptors: [new Float32Array([0, 0, 0]), new Float32Array([1, 1, 1])],
        };
        expect(computePersonConfidence(person)).toBeCloseTo(Math.sqrt(3), 5);
    });

    test('averages pairwise distances for three descriptors', () => {
        const A = new Float32Array([0, 0]);
        const B = new Float32Array([3, 4]);
        const C = new Float32Array([0, 0]);
        const person = { descriptors: [A, B, C] };
        expect(computePersonConfidence(person)).toBeCloseTo(10 / 3, 5);
    });
});

describe('computeFaceQualityScore', () => {
    test('scores sane faces higher than tiny elongated faces', () => {
        const { computeFaceQualityScore } = require('../lib/faceIndexer');
        const good = computeFaceQualityScore({ score: 0.95, w: 140, h: 140 });
        const poor = computeFaceQualityScore({ score: 0.6, w: 20, h: 100 });
        expect(good).toBeGreaterThan(poor);
    });
});

describe('buildIndex backfills indexedUrls for a legacy index.json', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const crypto = require('crypto');

    let mediaDir;
    let dataDir;
    let origEnv;

    beforeEach(() => {
        origEnv = { ...process.env };
        mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-media-'));
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-data-'));
        process.env.FACE_MEDIA_DIR = mediaDir;
        process.env.FACE_DATA_DIR = dataDir;
        jest.resetModules();
    });

    afterEach(() => {
        process.env = origEnv;
        fs.rmSync(mediaDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
        jest.resetModules();
    });

    test('reports a legacy-indexed file in getFaceCoverage() without reprocessing it, and persists it', async () => {
        jest.doMock('../lib/faceSidecarClient', () => ({
            health: jest.fn().mockResolvedValue({ ok: true }),
            detectFaces: jest.fn(), // should never be called for the already-indexed file below
        }));

        const filename = 'already-indexed.jpg';
        fs.writeFileSync(path.join(mediaDir, filename), 'bytes');

        const rel = filename;
        const hash = crypto.createHash('sha1').update(rel).digest('hex');

        // A face-index.json written before `indexedUrls` existed: the file
        // is already marked processed (by hash) but has no URL recorded.
        fs.writeFileSync(
            path.join(dataDir, 'face-index.json'),
            JSON.stringify({
                version: 2,
                model: 'buffalo_l',
                dim: 512,
                indexed: [hash],
                faces: [],
                persons: [],
            }),
        );

        const faceIndexer = require('../lib/faceIndexer');
        const faceSidecar = require('../lib/faceSidecarClient');

        await faceIndexer.buildIndex([{ url: `/media-files/${filename}`, type: 'image' }]);

        expect(faceSidecar.detectFaces).not.toHaveBeenCalled();
        expect(faceIndexer.getFaceCoverage().indexed).toEqual([`/media-files/${filename}`]);

        const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'face-index.json'), 'utf8'));
        expect(persisted.indexedUrls).toEqual([`/media-files/${filename}`]);
    });
});

describe('buildIndex retries a file after a transient detection failure', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    let mediaDir;
    let dataDir;
    let origEnv;

    beforeEach(() => {
        origEnv = { ...process.env };
        mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-media-'));
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-data-'));
        process.env.FACE_MEDIA_DIR = mediaDir;
        process.env.FACE_DATA_DIR = dataDir;
        jest.resetModules();
    });

    afterEach(() => {
        process.env = origEnv;
        fs.rmSync(mediaDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
        jest.resetModules();
    });

    test('a transient failure (no HTTP response) leaves the file eligible; a permanent one does not', async () => {
        const detectFaces = jest.fn();
        jest.doMock('../lib/faceSidecarClient', () => ({
            health: jest.fn().mockResolvedValue({ ok: true }),
            detectFaces,
        }));

        fs.writeFileSync(path.join(mediaDir, 'transient.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'permanent.jpg'), 'bytes');
        const files = [
            { url: '/media-files/transient.jpg', type: 'image' },
            { url: '/media-files/permanent.jpg', type: 'image' },
        ];

        const faceIndexer = require('../lib/faceIndexer');

        // First scan: sidecar unreachable for "transient.jpg" (no response
        // at all -> no `status` field), and rejects "permanent.jpg" outright
        // (a real HTTP response -> `status` present).
        detectFaces.mockImplementation(async (absPath) => {
            if (absPath.endsWith('transient.jpg')) return { ok: false, error: 'timeout' };
            return { ok: false, error: 'image_decode_failed', status: 400 };
        });
        await faceIndexer.buildIndex(files);

        expect(faceIndexer.getFaceCoverage().indexed).toEqual([
            '/media-files/permanent.jpg',
        ]);

        // Second scan: sidecar back up for everyone. Only the transient
        // file should still be eligible — the permanent one was already
        // marked processed and must not be retried.
        detectFaces.mockReset();
        detectFaces.mockResolvedValue({ ok: true, faces: [] });
        await faceIndexer.buildIndex(files);

        expect(detectFaces).toHaveBeenCalledTimes(1);
        expect(detectFaces).toHaveBeenCalledWith(
            expect.stringContaining('transient.jpg'),
        );
        expect(faceIndexer.getFaceCoverage().indexed.sort()).toEqual([
            '/media-files/permanent.jpg',
            '/media-files/transient.jpg',
        ]);
    });
});
