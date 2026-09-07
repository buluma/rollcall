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

describe('rebuildPersons does not produce or perpetuate duplicate default names', () => {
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

    // Reproduces the bug from the screenshot: two genuinely different
    // persons ('pA' and 'pB') already share the literal name "Person 3" in
    // an old index (as could happen before this fix — each rebuild's
    // default-name counter reset to 1). A fresh rebuild that matches both
    // back to their existing IDs must not perpetuate the collision.
    test('a rebuild renames the second of two persons that already share a default name', async () => {
        fs.writeFileSync(path.join(mediaDir, 'a.jpg'), 'bytes-a');
        fs.writeFileSync(path.join(mediaDir, 'b.jpg'), 'bytes-b');

        fs.writeFileSync(
            path.join(dataDir, 'face-index.json'),
            JSON.stringify({
                version: 2,
                model: 'buffalo_l',
                dim: 512,
                indexed: [],
                indexedUrls: [],
                faces: [],
                persons: [
                    { id: 'pA', name: 'Person 3', mediaUrls: ['/media-files/a.jpg'], faceCount: 1 },
                    { id: 'pB', name: 'Person 3', mediaUrls: ['/media-files/b.jpg'], faceCount: 1 },
                ],
            }),
        );

        const embeddingFor = (n) => new Array(512).fill(n);
        jest.doMock('../lib/faceSidecarClient', () => ({
            health: jest.fn().mockResolvedValue({ ok: true }),
            detectFaces: jest.fn(async (absPath) => ({
                ok: true,
                faces: [
                    {
                        x: 0,
                        y: 0,
                        w: 10,
                        h: 10,
                        score: 0.9,
                        embedding: embeddingFor(absPath.endsWith('a.jpg') ? 0.1 : 0.2),
                    },
                ],
            })),
            // One face per cluster, no centroid — forces matchExistingPerson
            // to match by mediaUrl overlap, which is what actually carries
            // the pre-existing "Person 3" name forward for both.
            clusterFaces: jest.fn(async (faces) => ({
                ok: true,
                clusters: faces.map((face, i) => ({
                    memberIdxs: [i],
                    faceCount: 1,
                    centroid: null,
                })),
                noise: [],
            })),
        }));

        const faceIndexer = require('../lib/faceIndexer');
        await faceIndexer.buildIndex([
            { url: '/media-files/a.jpg', type: 'image' },
            { url: '/media-files/b.jpg', type: 'image' },
        ]);

        const persons = faceIndexer.getPersons();
        expect(persons).toHaveLength(2);
        const names = persons.map((p) => p.name).sort();
        expect(new Set(names).size).toBe(2); // no duplicates
        expect(names).toEqual(['Person 3', 'Person 4']); // renumbered past the existing max, not restarted at 1
    });

    // A user who deliberately renames someone to the literal text "Person 5"
    // must never have that name reassigned by the dedup pass, even if it
    // collides with an actual auto-generated default name — the dedup is
    // driven by the persisted nameSource field, not a regex on the text.
    test('an intentional custom name that looks like a default is never renamed', async () => {
        fs.writeFileSync(path.join(mediaDir, 'custom.jpg'), 'bytes-c');
        fs.writeFileSync(path.join(mediaDir, 'legacy.jpg'), 'bytes-l');

        fs.writeFileSync(
            path.join(dataDir, 'face-index.json'),
            JSON.stringify({
                version: 2,
                model: 'buffalo_l',
                dim: 512,
                indexed: [],
                indexedUrls: [],
                faces: [],
                persons: [
                    {
                        id: 'pCustom',
                        name: 'Person 5',
                        nameSource: 'custom', // user explicitly typed this
                        mediaUrls: ['/media-files/custom.jpg'],
                        faceCount: 1,
                    },
                    {
                        id: 'pLegacy',
                        name: 'Person 5', // pre-existing collision, no nameSource (legacy data)
                        mediaUrls: ['/media-files/legacy.jpg'],
                        faceCount: 1,
                    },
                ],
            }),
        );

        jest.doMock('../lib/faceSidecarClient', () => ({
            health: jest.fn().mockResolvedValue({ ok: true }),
            detectFaces: jest.fn(async (absPath) => ({
                ok: true,
                faces: [
                    {
                        x: 0,
                        y: 0,
                        w: 10,
                        h: 10,
                        score: 0.9,
                        embedding: new Array(512).fill(absPath.endsWith('custom.jpg') ? 0.1 : 0.2),
                    },
                ],
            })),
            clusterFaces: jest.fn(async (faces) => ({
                ok: true,
                clusters: faces.map((face, i) => ({ memberIdxs: [i], faceCount: 1, centroid: null })),
                noise: [],
            })),
        }));

        const faceIndexer = require('../lib/faceIndexer');
        await faceIndexer.buildIndex([
            { url: '/media-files/custom.jpg', type: 'image' },
            { url: '/media-files/legacy.jpg', type: 'image' },
        ]);

        const persons = faceIndexer._private.loadIndex().persons;
        const custom = persons.find((p) => p.id === 'pCustom');
        const legacy = persons.find((p) => p.id === 'pLegacy');
        expect(custom.name).toBe('Person 5'); // untouched
        expect(custom.nameSource).toBe('custom');
        expect(legacy.name).not.toBe('Person 5'); // renamed to resolve the collision
        expect(legacy.nameSource).toBe('default');
    });

    test('renamePerson() marks the new name as custom, exempting it from future dedup', () => {
        fs.writeFileSync(
            path.join(dataDir, 'face-index.json'),
            JSON.stringify({
                version: 2,
                model: 'buffalo_l',
                dim: 512,
                indexed: [],
                indexedUrls: [],
                faces: [],
                persons: [{ id: 'p1', name: 'Person 1', nameSource: 'default', faceCount: 1 }],
            }),
        );
        const faceIndexer = require('../lib/faceIndexer');
        expect(faceIndexer.renamePerson('p1', 'Person 5')).toBe(true);
        const person = faceIndexer._private.loadIndex().persons.find((p) => p.id === 'p1');
        expect(person.name).toBe('Person 5');
        expect(person.nameSource).toBe('custom');
    });
});

describe('rebuildPersons defaults a new person\'s name to the TikTok handle their video came from', () => {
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

    test('single-handle cluster -> named after the handle; mixed/missing handles -> falls back to Person N', async () => {
        // single.jpg: one file, one handle, one new person -> named "@nze.kookie".
        // multiA.jpg + multiB.jpg: two different handles' faces land in the
        // *same* cluster (simulating two people from different accounts'
        // videos somehow clustering as one person) -> ambiguous, falls back.
        // nohandle.jpg: no sourceHandle (e.g. a file dropped into
        // FACE_MEDIA_DIR directly, not downloaded via /tiktok/download) ->
        // falls back.
        // partialA.jpg (handled) + partialB.jpg (no handle) land in the same
        // cluster -> not every face traces to the handle, must fall back
        // too, not silently ignore the handle-less face and use the handle.
        fs.writeFileSync(path.join(mediaDir, 'single.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'multiA.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'multiB.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'nohandle.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'partialA.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'partialB.jpg'), 'bytes');

        const files = [
            { url: '/media-files/single.jpg', type: 'image', sourceHandle: '@nze.kookie' },
            { url: '/media-files/multiA.jpg', type: 'image', sourceHandle: '@alice' },
            { url: '/media-files/multiB.jpg', type: 'image', sourceHandle: '@bob' },
            { url: '/media-files/nohandle.jpg', type: 'image' }, // no sourceHandle at all
            { url: '/media-files/partialA.jpg', type: 'image', sourceHandle: '@carol' },
            { url: '/media-files/partialB.jpg', type: 'image' }, // no sourceHandle
        ];

        jest.doMock('../lib/faceSidecarClient', () => ({
            health: jest.fn().mockResolvedValue({ ok: true }),
            detectFaces: jest.fn(async (absPath) => ({
                ok: true,
                faces: [
                    {
                        x: 0,
                        y: 0,
                        w: 10,
                        h: 10,
                        score: 0.9,
                        embedding: new Array(512).fill(
                            absPath.endsWith('single.jpg')
                                ? 0.1
                                : absPath.endsWith('multiA.jpg')
                                  ? 0.2
                                  : absPath.endsWith('multiB.jpg')
                                    ? 0.3
                                    : absPath.endsWith('nohandle.jpg')
                                      ? 0.4
                                      : absPath.endsWith('partialA.jpg')
                                        ? 0.5
                                        : 0.6,
                        ),
                    },
                ],
            })),
            // Cluster order tracks detection order (single, multiA, multiB,
            // nohandle, partialA, partialB) -> face indices 0-5. Group
            // multiA+multiB (1,2) for the mixed-handle case and
            // partialA+partialB (4,5) for the handle+no-handle case; single
            // (0) and nohandle (3) each get their own single-face cluster.
            clusterFaces: jest.fn(async (faces) => ({
                ok: true,
                clusters: [
                    { memberIdxs: [0], faceCount: 1, centroid: null },
                    { memberIdxs: [1, 2], faceCount: 2, centroid: null },
                    { memberIdxs: [3], faceCount: 1, centroid: null },
                    { memberIdxs: [4, 5], faceCount: 2, centroid: null },
                ].filter((c) => c.memberIdxs.every((i) => i < faces.length)),
                noise: [],
            })),
        }));

        const faceIndexer = require('../lib/faceIndexer');
        await faceIndexer.buildIndex(files);

        const persons = faceIndexer.getPersons();
        expect(persons).toHaveLength(4);
        const byMediaUrl = (url) => persons.find((p) => p.mediaUrls.includes(url));

        expect(byMediaUrl('/media-files/single.jpg').name).toBe('@nze.kookie');
        expect(byMediaUrl('/media-files/multiA.jpg').name).toMatch(/^Person \d+$/);
        expect(byMediaUrl('/media-files/multiA.jpg').id).toBe(
            byMediaUrl('/media-files/multiB.jpg').id,
        ); // confirms they really did land in the same cluster/person
        expect(byMediaUrl('/media-files/nohandle.jpg').name).toMatch(/^Person \d+$/);

        // The bug this regression covers: a handle-less face in the cluster
        // must not be silently dropped, letting the one present handle win.
        expect(byMediaUrl('/media-files/partialA.jpg').name).not.toBe('@carol');
        expect(byMediaUrl('/media-files/partialA.jpg').name).toMatch(/^Person \d+$/);
        expect(byMediaUrl('/media-files/partialA.jpg').id).toBe(
            byMediaUrl('/media-files/partialB.jpg').id,
        );
    });
});

describe('deleteMediaFile', () => {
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

    const embedding = (fill) => Array(512).fill(fill);

    // Two files clustered onto the same person (multi.jpg + solo-a.jpg), and
    // a second person with only one file (solo-b.jpg) — set up directly as a
    // face-index.json fixture (same pattern as the describe blocks above)
    // rather than going through buildIndex()/rebuildPersons(), since this is
    // testing deleteMediaFile()'s own bookkeeping, not clustering.
    function seedIndex() {
        fs.writeFileSync(path.join(mediaDir, 'multi.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'solo-a.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'solo-b.jpg'), 'bytes');

        const facesDir = path.join(dataDir, '.faces');
        fs.mkdirSync(facesDir, { recursive: true });
        fs.writeFileSync(path.join(facesDir, 'face-multi.jpg'), 'crop');
        fs.writeFileSync(path.join(facesDir, 'face-solo-a.jpg'), 'crop');
        fs.writeFileSync(path.join(facesDir, 'face-solo-b.jpg'), 'crop');
        fs.writeFileSync(path.join(facesDir, 'personA.jpg'), 'crop');
        fs.writeFileSync(path.join(facesDir, 'personB.jpg'), 'crop');

        fs.writeFileSync(
            path.join(dataDir, 'face-index.json'),
            JSON.stringify({
                version: 2,
                model: 'buffalo_l',
                dim: 512,
                indexed: ['hash-multi', 'hash-solo-a', 'hash-solo-b'],
                indexedUrls: [
                    '/media-files/multi.jpg',
                    '/media-files/solo-a.jpg',
                    '/media-files/solo-b.jpg',
                ],
                faces: [
                    {
                        id: 'face1',
                        mediaUrl: '/media-files/multi.jpg',
                        personId: 'personA',
                        embedding: embedding(0.1),
                        qualityScore: 0.9,
                        cropUrl: '/api/media/face/face-multi.jpg',
                    },
                    {
                        id: 'face2',
                        mediaUrl: '/media-files/solo-a.jpg',
                        personId: 'personA',
                        embedding: embedding(0.2),
                        qualityScore: 0.5,
                        cropUrl: '/api/media/face/face-solo-a.jpg',
                    },
                    {
                        id: 'face3',
                        mediaUrl: '/media-files/solo-b.jpg',
                        personId: 'personB',
                        embedding: embedding(0.9),
                        qualityScore: 0.7,
                        cropUrl: '/api/media/face/face-solo-b.jpg',
                    },
                ],
                persons: [
                    {
                        id: 'personA',
                        name: 'Alice',
                        faceUrl: '/api/media/face/personA.jpg',
                        mediaUrls: ['/media-files/multi.jpg', '/media-files/solo-a.jpg'],
                        faceCount: 2,
                    },
                    {
                        id: 'personB',
                        name: 'Bob',
                        faceUrl: '/api/media/face/personB.jpg',
                        mediaUrls: ['/media-files/solo-b.jpg'],
                        faceCount: 1,
                    },
                ],
            }),
        );

        return { facesDir };
    }

    test('deletes the file from disk and its face/index entries, keeping the person alive on remaining faces', () => {
        const { facesDir } = seedIndex();
        const faceIndexer = require('../lib/faceIndexer');

        const result = faceIndexer.deleteMediaFile('/media-files/multi.jpg');
        expect(result).toEqual({ ok: true, rel: 'multi.jpg' });
        expect(fs.existsSync(path.join(mediaDir, 'multi.jpg'))).toBe(false);

        const persons = faceIndexer.getPersons();
        expect(persons).toHaveLength(2); // personA survives (solo-a.jpg face remains)
        const alice = persons.find((p) => p.id === 'personA');
        expect(alice.mediaUrls).toEqual(['/media-files/solo-a.jpg']);
        expect(alice.count).toBe(1);

        expect(faceIndexer.getFaceCoverage().indexed).not.toContain('/media-files/multi.jpg');
        expect(faceIndexer.getFaceCoverage().detected).not.toContain('/media-files/multi.jpg');

        // The deleted face's own crop file is gone; the surviving face's
        // crop (still referenced by personA) is untouched.
        expect(fs.existsSync(path.join(facesDir, 'face-multi.jpg'))).toBe(false);
        expect(fs.existsSync(path.join(facesDir, 'face-solo-a.jpg'))).toBe(true);
    });

    test('removes the person entirely (and their face crop) when their last file is deleted', () => {
        const { facesDir } = seedIndex();
        const faceIndexer = require('../lib/faceIndexer');

        const result = faceIndexer.deleteMediaFile('/media-files/solo-b.jpg');
        expect(result).toEqual({ ok: true, rel: 'solo-b.jpg' });
        expect(fs.existsSync(path.join(mediaDir, 'solo-b.jpg'))).toBe(false);

        const persons = faceIndexer.getPersons();
        expect(persons.map((p) => p.id)).toEqual(['personA']); // personB is gone
        expect(fs.existsSync(path.join(facesDir, 'personB.jpg'))).toBe(false);
    });

    test('rejects a url outside /media-files/ without touching disk or the index', () => {
        seedIndex();
        const faceIndexer = require('../lib/faceIndexer');

        const result = faceIndexer.deleteMediaFile('/etc/passwd');
        expect(result.ok).toBe(false);
        expect(result.status).toBe(400);
        expect(faceIndexer.getPersons()).toHaveLength(2);
    });

    test('is a no-op-safe success for a file that was never indexed (still deletes it from disk)', () => {
        fs.writeFileSync(path.join(mediaDir, 'untracked.jpg'), 'bytes');
        const faceIndexer = require('../lib/faceIndexer');

        const result = faceIndexer.deleteMediaFile('/media-files/untracked.jpg');
        expect(result).toEqual({ ok: true, rel: 'untracked.jpg' });
        expect(fs.existsSync(path.join(mediaDir, 'untracked.jpg'))).toBe(false);
    });
});
