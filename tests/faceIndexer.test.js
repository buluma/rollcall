'use strict';

const testWithBunPort = typeof Bun === 'undefined' ? test : test.skip;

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

describe('saved collections', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  let dataDir;
  let originalDataDir;

  beforeEach(() => {
    originalDataDir = process.env.ROLLCALL_DATA_DIR;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-collections-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
    else process.env.ROLLCALL_DATA_DIR = originalDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('persists query criteria and removes a collection by id', () => {
    const indexer = require('../lib/faceIndexer');
    const collection = indexer.saveCollection('Trip faces', {
      search: 'coast',
      tag: '#travel',
      coverage: 'faces',
      sort: 'date-desc',
    });

    expect(collection).toMatchObject({ name: 'Trip faces', filters: { tag: '#travel' } });
    expect(indexer.getSavedCollections()).toEqual([collection]);
    expect(indexer.deleteSavedCollection(collection.id)).toBe(true);
    expect(indexer.getSavedCollections()).toEqual([]);
  });

  test('keeps sizes and sorting by size, and drops a size that is none', () => {
    const indexer = require('../lib/faceIndexer');
    const save = (filters) => indexer.saveCollection('Big ones', filters).filters;
    expect(save({ minMb: 50, maxMb: null, sort: 'size-desc' })).toMatchObject({
      minMb: 50,
      sort: 'size-desc',
    });
    expect(save({ sort: 'added' }).sort).toBe('added');
    expect(save({ sort: 'sideways' }).sort).toBe('date-desc');
    for (const minMb of [null, -1, '50', NaN]) expect(save({ minMb })).not.toHaveProperty('minMb');
    const { id } = indexer.getSavedCollections()[0];
    const edited = indexer.updateSavedCollection(id, 'Small ones', { maxMb: 0.5 });
    expect(edited.filters.maxMb).toBe(0.5);
    expect(edited.filters).not.toHaveProperty('minMb');
  });
});

describe('saved collections during an index run', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-coll-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-coll-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // buildIndex() re-reads the index after detection, then awaits the sidecar
  // again while clustering; a collection saved or deleted in that window
  // must not be overwritten by the final save.
  test('a collection saved and one deleted mid-cluster both survive the commit', async () => {
    fs.writeFileSync(path.join(mediaDir, 'photo.jpg'), 'bytes');
    const faceSidecar = require('../lib/faceSidecarClient');
    const faceIndexer = require('../lib/faceIndexer');
    const doomed = faceIndexer.saveCollection('Doomed', { search: 'a' });
    let created;
    // Unmocked, health() hits ROLLCALL_SIDECAR_URL, so the run only reaches
    // clustering on a machine that happens to have a sidecar running.
    faceSidecar.health = jest.fn().mockResolvedValue({ ok: true });
    faceSidecar.detectFaces = jest.fn().mockResolvedValue({
      ok: true,
      faces: [{ x: 100, y: 150, w: 120, h: 160, score: 0.9, embedding: new Array(512).fill(0.1) }],
    });
    faceSidecar.clusterFaces = jest.fn().mockImplementation(async () => {
      created = faceIndexer.saveCollection('Created mid-cluster', { search: 'b' });
      faceIndexer.deleteSavedCollection(doomed.id);
      return { ok: true, clusters: [], noise: [0] };
    });

    await faceIndexer.buildIndex([{ url: '/media-files/photo.jpg', type: 'image' }]);

    expect(faceSidecar.clusterFaces).toHaveBeenCalled();
    expect(faceIndexer.getSavedCollections().map((c) => c.id)).toEqual([created.id]);
  });
});

describe('getPersons isUnidentified', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  let dataDir;
  let originalDataDir;

  beforeEach(() => {
    originalDataDir = process.env.ROLLCALL_DATA_DIR;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-unidentified-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
    else process.env.ROLLCALL_DATA_DIR = originalDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  // A handle-keyed person is created with nameSource 'default' (its name is
  // just the handle), but a known TikTok handle is a person's identity, so
  // only clusters with no handle at all belong in the unknown inbox.
  test('flags only handle-less, auto-named people as unidentified', () => {
    const persons = [
      { id: 'handle', name: '@alice', nameSource: 'default', identityHandle: 'alice' },
      { id: 'merged', name: '@bob', nameSource: 'default', sourceHandles: ['bob'] },
      { id: 'cluster', name: 'Person 3', nameSource: 'default', sourceHandles: [] },
      { id: 'renamed', name: 'Person 5', nameSource: 'custom' },
      { id: 'legacy', name: 'Person 7' },
      { id: 'legacy-named', name: 'Carol' },
    ];
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({ version: 2, model: 'buffalo_l', dim: 512, persons, faces: [] }),
    );
    const indexer = require('../lib/faceIndexer');

    const flags = Object.fromEntries(indexer.getPersons().map((p) => [p.id, p.isUnidentified]));
    expect(flags).toEqual({
      handle: false,
      merged: false,
      cluster: true,
      renamed: false,
      legacy: true,
      'legacy-named': false,
    });
  });
});

describe('startup migration from face-people-indexer-branded data files', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-migrate-data-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('imports face-index.json and renames legacy face assets on require', () => {
    fs.writeFileSync(
      path.join(dataDir, 'face-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [],
        persons: [],
      }),
    );
    fs.mkdirSync(path.join(dataDir, '.faces'));
    fs.writeFileSync(path.join(dataDir, '.faces', 'personA.jpg'), 'crop-bytes');

    const indexer = require('../lib/faceIndexer');
    indexer._private.loadIndex();

    expect(fs.existsSync(path.join(dataDir, 'face-index.json'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, '.faces'))).toBe(false);
    expect(require('../lib/sqliteStore').read('face-index').version).toBe(2);
    expect(fs.existsSync(path.join(dataDir, 'rollcall-index.json.migrated'))).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, '.rollcall', 'personA.jpg'), 'utf8')).toBe(
      'crop-bytes',
    );
  });

  test('does nothing when only the new names exist', () => {
    fs.mkdirSync(path.join(dataDir, '.rollcall'));
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({ version: 2, model: 'buffalo_l', dim: 512 }),
    );

    const indexer = require('../lib/faceIndexer');
    expect(() => indexer._private.loadIndex()).not.toThrow();

    expect(fs.existsSync(path.join(dataDir, 'face-index.json'))).toBe(false);
    expect(require('../lib/sqliteStore').read('face-index').version).toBe(2);
    expect(fs.existsSync(path.join(dataDir, 'rollcall-index.json.migrated'))).toBe(true);
  });

  test('never overwrites an already-migrated rollcall-index.json with a stale legacy one', () => {
    fs.writeFileSync(
      path.join(dataDir, 'face-index.json'),
      JSON.stringify({ version: 2, model: 'buffalo_l', dim: 512, marker: 'legacy' }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({ version: 2, model: 'buffalo_l', dim: 512, marker: 'current' }),
    );

    const indexer = require('../lib/faceIndexer');
    indexer._private.loadIndex();

    const persisted = require('../lib/sqliteStore').read('face-index');
    expect(persisted.marker).toBe('current');
    // Legacy file is left alone (not renamed away, not deleted) since the
    // new name already exists — surfaces the conflict instead of silently
    // discarding whichever side loses.
    expect(fs.existsSync(path.join(dataDir, 'face-index.json'))).toBe(true);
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
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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

    // A rollcall-index.json written before `indexedUrls` existed: the file
    // is already marked processed (by hash) but has no URL recorded.
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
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

    const persisted = require('../lib/sqliteStore').read('face-index');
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
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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

    expect(faceIndexer.getFaceCoverage().indexed).toEqual(['/media-files/permanent.jpg']);

    // Second scan: sidecar back up for everyone. Only the transient
    // file should still be eligible — the permanent one was already
    // marked processed and must not be retried.
    detectFaces.mockReset();
    detectFaces.mockResolvedValue({ ok: true, faces: [] });
    await faceIndexer.buildIndex(files);

    expect(detectFaces).toHaveBeenCalledTimes(1);
    expect(detectFaces).toHaveBeenCalledWith(expect.stringContaining('transient.jpg'));
    expect(faceIndexer.getFaceCoverage().indexed.sort()).toEqual([
      '/media-files/permanent.jpg',
      '/media-files/transient.jpg',
    ]);
  });

  // RC-147: 503 is about the service, not the file. A face model that failed
  // to load used to get every new file recorded as scanned without faces.
  test('a file is tried again when the face model could not be loaded', async () => {
    const detectFaces = jest
      .fn()
      .mockResolvedValue({ ok: false, error: 'model_not_ready', status: 503 });
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces,
    }));
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'bytes');
    const files = [{ url: '/media-files/new.jpg', type: 'image' }];
    const faceIndexer = require('../lib/faceIndexer');

    expect(await faceIndexer.buildIndex(files)).toMatchObject({ retryable: true });
    expect(faceIndexer.getFaceCoverage().indexed).toEqual([]);

    detectFaces.mockResolvedValue({ ok: true, faces: [] });
    await faceIndexer.buildIndex(files);
    expect(faceIndexer.getFaceCoverage().indexed).toEqual(['/media-files/new.jpg']);
  });

  // A file listed in allMediaFiles but missing on disk at the moment
  // indexFile() gets to it (write still in flight, deleted between the
  // scan's file list being built and this file's turn) used to be
  // reported ok:true with zero faces — permanently marking it indexed
  // with nothing ever looking at it again.
  test('a file missing on disk is left eligible for retry, not marked indexed', async () => {
    const detectFaces = jest.fn().mockResolvedValue({ ok: true, faces: [] });
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces,
    }));

    // Deliberately not written to mediaDir.
    const files = [{ url: '/media-files/missing.jpg', type: 'image' }];

    const faceIndexer = require('../lib/faceIndexer');
    const result = await faceIndexer.buildIndex(files);

    expect(detectFaces).not.toHaveBeenCalled();
    expect(result.retryable).toBe(true);
    expect(faceIndexer.getFaceCoverage().indexed).toEqual([]);

    // Once the file actually shows up, a later scan indexes it normally.
    fs.writeFileSync(path.join(mediaDir, 'missing.jpg'), 'bytes');
    await faceIndexer.buildIndex(files);
    expect(detectFaces).toHaveBeenCalledTimes(1);
    expect(faceIndexer.getFaceCoverage().indexed).toEqual(['/media-files/missing.jpg']);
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
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [],
        persons: [
          {
            id: 'pA',
            name: 'Person 3',
            mediaUrls: ['/media-files/a.jpg'],
            faceCount: 1,
          },
          {
            id: 'pB',
            name: 'Person 3',
            mediaUrls: ['/media-files/b.jpg'],
            faceCount: 1,
          },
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
      path.join(dataDir, 'rollcall-index.json'),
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
      path.join(dataDir, 'rollcall-index.json'),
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

describe('rebuildPersons turns DBSCAN noise into singleton persons', () => {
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
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  // A single appearance of someone new falls below ROLLCALL_CLUSTER_MIN_POINTS
  // (default 2) and comes back as sidecar "noise" rather than a cluster.
  // That used to be dropped outright — a face detected on the media card
  // with nobody to show for it in the persons grid.
  test('a lone face below min_points still becomes a person, not nothing', async () => {
    fs.writeFileSync(path.join(mediaDir, 'solo.jpg'), 'bytes');

    const embedding = new Array(512).fill(0.4);
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding }],
      }),
      // Sidecar found one face and couldn't cluster it with anything
      // else — reported as noise, not a cluster.
      clusterFaces: jest.fn(async () => ({
        ok: true,
        clusters: [],
        noise: [0],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex([{ url: '/media-files/solo.jpg', type: 'image' }]);

    const persons = faceIndexer.getPersons();
    expect(persons).toHaveLength(1);
    expect(persons[0].count).toBe(1);
    expect(persons[0].mediaUrls).toEqual(['/media-files/solo.jpg']);
  });

  // matchExistingPerson() only does embedding-distance matching when
  // cluster.centroid is set — a singleton noise cluster needs its own
  // face's embedding as its centroid, or an isolated re-appearance of an
  // existing person (a new video, no shared mediaUrl) can never re-match
  // and always mints a duplicate person instead.
  test('a lone face re-matches an existing person by embedding, not just mediaUrl overlap', async () => {
    fs.writeFileSync(path.join(mediaDir, 'again.jpg'), 'bytes');

    const embedding = new Array(512).fill(0.4);
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [],
        persons: [
          {
            id: 'pExisting',
            name: 'Alice',
            nameSource: 'custom',
            mediaUrls: ['/media-files/other.jpg'], // no overlap with the new file
            centroid: embedding,
            faceCount: 1,
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding }],
      }),
      clusterFaces: jest.fn(async () => ({
        ok: true,
        clusters: [],
        noise: [0],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex([{ url: '/media-files/again.jpg', type: 'image' }]);

    const persons = faceIndexer.getPersons();
    expect(persons).toHaveLength(1);
    expect(persons[0].id).toBe('pExisting');
    expect(persons[0].name).toBe('Alice');
  });
});

// The actual point of reassignFace()/pinnedPersonId: a manual reassignment
// must survive the very next rescan that triggers rebuildPersons() (any
// scan that detects at least one new file — see buildIndex's detectedAny
// check), not just look right until then. Without the pin, this rebuild's
// fresh DBSCAN clustering would put fA's embedding back wherever it's
// actually closest to, silently undoing the reassignment.
describe('rebuildPersons respects a pinned face across a real rescan', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-pin-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-pin-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('a face reassigned away from its natural cluster stays with its pin target instead of reclustering back', async () => {
    fs.writeFileSync(path.join(mediaDir, 'alice.jpg'), 'bytes-alice');
    fs.writeFileSync(path.join(mediaDir, 'bob.jpg'), 'bytes-bob');
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'bytes-new'); // not yet indexed — forces a real rebuild

    const embeddingA = new Array(512).fill(0.1);
    const embeddingB = new Array(512).fill(0.9);
    const embeddingNew = new Array(512).fill(0.5);
    // eligibleFiles() skips a file whose sha1(relPath) is already in
    // `indexed` — matching the real hash (not a placeholder string) is
    // what actually makes alice.jpg/bob.jpg "already indexed" here, so
    // only new.jpg goes through detectFaces below.
    const hashOf = (rel) => require('crypto').createHash('sha1').update(rel).digest('hex');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('alice.jpg'), hashOf('bob.jpg')],
        indexedUrls: ['/media-files/alice.jpg', '/media-files/bob.jpg'],
        faces: [
          {
            id: 'fA',
            mediaUrl: '/media-files/alice.jpg',
            personId: 'personA',
            embedding: embeddingA,
            qualityScore: 0.9,
          },
          {
            id: 'fB',
            mediaUrl: '/media-files/bob.jpg',
            personId: 'personB',
            embedding: embeddingB,
            qualityScore: 0.9,
          },
        ],
        persons: [
          {
            id: 'personA',
            name: 'Alice',
            nameSource: 'custom',
            mediaUrls: ['/media-files/alice.jpg'],
            centroid: embeddingA,
            faceCount: 1,
          },
          {
            id: 'personB',
            name: 'Bob',
            nameSource: 'custom',
            mediaUrls: ['/media-files/bob.jpg'],
            centroid: embeddingB,
            faceCount: 1,
          },
        ],
      }),
    );

    let clusterFacesCallArg = null;
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      // Only new.jpg is eligible for detection — alice.jpg/bob.jpg are
      // already indexed above.
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
      }),
      clusterFaces: jest.fn(async (faces) => {
        clusterFacesCallArg = faces;
        // Everyone as noise/singletons — fB re-matches personB by
        // (unchanged) embedding distance, the new face mints fresh.
        return { ok: true, clusters: [], noise: faces.map((_, i) => i) };
      }),
    }));

    const faceIndexer = require('../lib/faceIndexer');

    // The manual reassignment this whole test is protecting — a person
    // curating their library decided fA is actually Bob, not Alice.
    expect(faceIndexer.reassignFace('fA', 'personB')).toBe(true);
    expect(faceIndexer.getPersons().find((p) => p.id === 'personA')).toBeUndefined();

    await faceIndexer.buildIndex([
      { url: '/media-files/alice.jpg', type: 'image' },
      { url: '/media-files/bob.jpg', type: 'image' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    // The pinned face (fA) never reached the clusterer at all — only fB
    // and the genuinely-new face did.
    expect(clusterFacesCallArg).toHaveLength(2);
    expect(clusterFacesCallArg.some((f) => f.id === 'fA')).toBe(false);
    expect(clusterFacesCallArg.some((f) => f.id === 'fB')).toBe(true);

    const persons = faceIndexer.getPersons();
    expect(persons.find((p) => p.id === 'personA')).toBeUndefined(); // stays gone
    const bob = persons.find((p) => p.id === 'personB');
    expect(bob.name).toBe('Bob'); // identity preserved, not renumbered
    expect(bob.count).toBe(2); // fB + the pinned fA
    expect(bob.mediaUrls.sort()).toEqual(['/media-files/alice.jpg', '/media-files/bob.jpg']);

    // The genuinely new face still gets its own person, unaffected by the
    // pin bookkeeping running alongside it.
    expect(persons).toHaveLength(2); // Bob + the new person from new.jpg
  });

  test('a stale pin (target person no longer exists) is dropped, letting the face recluster normally instead of getting lost', async () => {
    fs.writeFileSync(path.join(mediaDir, 'a.jpg'), 'bytes-a');
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'bytes-new');

    const embeddingA = new Array(512).fill(0.1);
    const embeddingNew = new Array(512).fill(0.5);
    const hashOf = (rel) => require('crypto').createHash('sha1').update(rel).digest('hex');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('a.jpg')],
        indexedUrls: ['/media-files/a.jpg'],
        // fA is pinned to "personB", but personB isn't in `persons` below —
        // e.g. deletePerson('personB') ran at some point without also
        // clearing fA's pin (deletePerson only ever resets personId).
        faces: [
          {
            id: 'fA',
            mediaUrl: '/media-files/a.jpg',
            personId: 'personB',
            pinnedPersonId: 'personB',
            embedding: embeddingA,
            qualityScore: 0.9,
          },
        ],
        persons: [],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
      }),
      clusterFaces: jest.fn(async (faces) => ({
        ok: true,
        clusters: [],
        noise: faces.map((_, i) => i),
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex([
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    const persons = faceIndexer.getPersons();
    expect(persons.find((p) => p.id === 'personB')).toBeUndefined();
    // fA got a real cluster of its own instead of vanishing — it went
    // through normal (re)clustering once its stale pin was dropped.
    const withA = persons.find((p) =>
      faceIndexer.getPersonWithFaces(p.id).faces.some((f) => f.id === 'fA'),
    );
    expect(withA).toBeDefined();
    expect(persons).toHaveLength(2); // fA's new person + new.jpg's
  });

  test('reconstructs a person from the old index when every one of their faces is a pinned one (none survived normal clustering)', async () => {
    fs.writeFileSync(path.join(mediaDir, 'd2.jpg'), 'bytes-d2');
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'bytes-new');

    const embeddingD2 = new Array(512).fill(0.3);
    const embeddingNew = new Array(512).fill(0.5);
    const hashOf = (rel) => require('crypto').createHash('sha1').update(rel).digest('hex');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('d2.jpg')],
        indexedUrls: ['/media-files/d2.jpg'],
        // personD's *only* remaining face (fD2) is a pinned one — e.g.
        // their one natural-cluster face was rejected earlier, leaving
        // nothing of theirs eligible for this rebuild's own clustering
        // pass to rebuild "personD" from.
        faces: [
          {
            id: 'fD2',
            mediaUrl: '/media-files/d2.jpg',
            personId: 'personD',
            pinnedPersonId: 'personD',
            embedding: embeddingD2,
            qualityScore: 0.9,
          },
        ],
        persons: [
          {
            id: 'personD',
            name: 'Dave',
            nameSource: 'custom',
            mediaUrls: ['/media-files/d2.jpg'],
            centroid: embeddingD2,
            faceCount: 1,
            jid: '1234@example.com',
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
      }),
      // Only new.jpg's face reaches the clusterer — fD2 is pinned.
      clusterFaces: jest.fn(async (faces) => ({
        ok: true,
        clusters: [],
        noise: faces.map((_, i) => i),
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex([
      { url: '/media-files/d2.jpg', type: 'image' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    const dave = faceIndexer.getPersons().find((p) => p.id === 'personD');
    expect(dave).toBeDefined();
    expect(dave.name).toBe('Dave'); // identity/jid preserved from the old index
    expect(dave.jid).toBe('1234@example.com');
    expect(dave.count).toBe(1);
    expect(dave.mediaUrls).toEqual(['/media-files/d2.jpg']);
  });

  // mergePerson() moves a source person's faces onto the target's personId
  // but (before this was fixed) never touched pinnedPersonId — a face
  // pinned to the source stayed "pinned to a person id that no longer
  // exists" post-merge, which the very next rebuild's stale-pin cleanup
  // then correctly-but-wrongly treats as abandoned and reclusters by
  // embedding, silently undoing the original manual reassignment the merge
  // was supposed to carry forward.
  test("mergePerson carries a pinned face's pin to the merge target, so it still skips clustering on the next rebuild", async () => {
    fs.writeFileSync(path.join(mediaDir, 'target.jpg'), 'bytes-target');
    fs.writeFileSync(path.join(mediaDir, 'pinned.jpg'), 'bytes-pinned');
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'bytes-new');

    const embeddingTarget = new Array(512).fill(0.95); // deliberately far from embeddingPinned
    const embeddingPinned = new Array(512).fill(0.05);
    const embeddingNew = new Array(512).fill(0.5);
    const hashOf = (rel) => require('crypto').createHash('sha1').update(rel).digest('hex');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('target.jpg'), hashOf('pinned.jpg')],
        indexedUrls: ['/media-files/target.jpg', '/media-files/pinned.jpg'],
        faces: [
          {
            id: 'fTarget',
            mediaUrl: '/media-files/target.jpg',
            personId: 'personTarget',
            embedding: embeddingTarget,
            qualityScore: 0.9,
          },
          {
            id: 'fPinned',
            mediaUrl: '/media-files/pinned.jpg',
            personId: 'personSource',
            pinnedPersonId: 'personSource',
            embedding: embeddingPinned,
            qualityScore: 0.9,
          },
        ],
        persons: [
          {
            id: 'personTarget',
            name: 'Target',
            mediaUrls: ['/media-files/target.jpg'],
            centroid: embeddingTarget,
            faceCount: 1,
          },
          {
            id: 'personSource',
            name: 'Source',
            mediaUrls: ['/media-files/pinned.jpg'],
            centroid: embeddingPinned,
            faceCount: 1,
          },
        ],
      }),
    );

    let clusterFacesCallArg = null;
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
      }),
      clusterFaces: jest.fn(async (faces) => {
        clusterFacesCallArg = faces;
        return { ok: true, clusters: [], noise: faces.map((_, i) => i) };
      }),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.mergePerson('personSource', 'personTarget')).toBe(true);

    await faceIndexer.buildIndex([
      { url: '/media-files/target.jpg', type: 'image' },
      { url: '/media-files/pinned.jpg', type: 'image' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    // fPinned's pin followed it to personTarget — it never reached the
    // clusterer at all, same as before the merge.
    expect(clusterFacesCallArg.some((f) => f.id === 'fPinned')).toBe(false);
    expect(clusterFacesCallArg.some((f) => f.id === 'fTarget')).toBe(false);
    expect(clusterFacesCallArg).toHaveLength(1); // only the new face; both merged clusters are pinned

    const target = faceIndexer.getPersons().find((p) => p.id === 'personTarget');
    expect(target).toBeDefined();
    expect(target.count).toBe(2); // fTarget + the still-pinned fPinned
    expect(target.mediaUrls.sort()).toEqual(['/media-files/pinned.jpg', '/media-files/target.jpg']);
  });
});

// Bug report: manually moving faces around eventually left two frequently
// co-appearing people (friends who show up in the same videos together)
// merged under one identity. Root cause: matchExistingPerson()'s mediaUrl
// overlap fallback used to trigger on a single shared file — exactly what
// two people who appear in the same video have, even the very first time
// either of them shows up as their own cluster. It must require the
// cluster's own media to be *majority* covered by a candidate person's
// history, not just non-zero overlap, before treating it as that person's
// identity continuing.
describe('rebuildPersons does not merge two different people who share one video', () => {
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
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test("a new person appearing alongside an existing person in one shared video doesn't steal that person's identity", async () => {
    // Alice is an existing person with two of her own faces on file: the
    // video she and Carol both appear in, plus a video that's only her.
    fs.writeFileSync(path.join(mediaDir, 'carol-solo.jpg'), 'bytes-carol');
    fs.writeFileSync(path.join(mediaDir, 'group-video.jpg'), 'bytes-group');
    fs.writeFileSync(path.join(mediaDir, 'alice-solo.jpg'), 'bytes-alice');

    const aliceEmbedding = new Array(512).fill(0.1);
    const carolEmbedding = new Array(512).fill(0.4);
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        // Order matters: this is exactly how rebuildPersons will see them
        // (existing faces first, then anything newly detected below),
        // which in turn controls which mocked cluster maps to whom.
        faces: [
          {
            id: 'fAlice1',
            mediaUrl: '/media-files/group-video.jpg',
            embedding: aliceEmbedding,
            qualityScore: 0.9,
          },
          {
            id: 'fAlice2',
            mediaUrl: '/media-files/alice-solo.jpg',
            embedding: aliceEmbedding,
            qualityScore: 0.9,
          },
          {
            id: 'fCarolGroup',
            mediaUrl: '/media-files/group-video.jpg',
            embedding: carolEmbedding,
            qualityScore: 0.9,
          },
        ],
        persons: [
          {
            id: 'pAlice',
            name: 'Alice',
            nameSource: 'custom',
            mediaUrls: ['/media-files/group-video.jpg', '/media-files/alice-solo.jpg'],
            faceCount: 2,
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: carolEmbedding }],
      }),
      // Carol's cluster (idx 2 + the newly-detected idx 3) is reported
      // *before* Alice's own (idx 0 + 1) — a real DBSCAN run makes no
      // ordering promise, and the bug this guards against only shows up
      // when the newcomer's cluster is resolved first. No centroids, so
      // matchExistingPerson falls through to the mediaUrl-overlap path for
      // both.
      clusterFaces: jest.fn(async () => ({
        ok: true,
        clusters: [
          { memberIdxs: [2, 3], faceCount: 2, centroid: null },
          { memberIdxs: [0, 1], faceCount: 2, centroid: null },
        ],
        noise: [],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex([{ url: '/media-files/carol-solo.jpg', type: 'image' }]);

    const persons = faceIndexer.getPersons();
    expect(persons).toHaveLength(2);

    const alice = persons.find((p) => p.id === 'pAlice');
    // Alice keeps her identity — she must not have been shut out of her
    // own person id by Carol's cluster claiming it first via a single
    // shared video.
    expect(alice).toBeTruthy();
    expect(alice.name).toBe('Alice');
    expect(alice.mediaUrls.sort()).toEqual([
      '/media-files/alice-solo.jpg',
      '/media-files/group-video.jpg',
    ]);

    const carol = persons.find((p) => p.id !== 'pAlice');
    expect(carol).toBeTruthy();
    expect(carol.name).not.toBe('Alice');
  });

  // CodeRabbit review follow-up: the majority check above (bestOverlap >
  // clusterUrls.size / 2) still let a *one-file* newcomer cluster through,
  // since 1 is trivially "more than half" of a cluster whose own size is
  // 1 — the exact same identity theft as the test above, just with the
  // newcomer's cluster shrunk to nothing but the shared file itself.
  test("a new person whose only file is one shared video doesn't steal an established person's identity", async () => {
    fs.writeFileSync(path.join(mediaDir, 'group-video.jpg'), 'bytes-group');
    fs.writeFileSync(path.join(mediaDir, 'alice-solo.jpg'), 'bytes-alice');
    fs.writeFileSync(path.join(mediaDir, 'extra.jpg'), 'bytes-extra');

    const aliceEmbedding = new Array(512).fill(0.1);
    const carolEmbedding = new Array(512).fill(0.4);
    const extraEmbedding = new Array(512).fill(0.7);
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        // Carol's only detected face so far is the one she shares with
        // Alice — no second file of her own yet. extra.jpg (a third,
        // unrelated person) is only here to give this run something new
        // to detect, which is what actually triggers rebuildPersons().
        faces: [
          {
            id: 'fAlice1',
            mediaUrl: '/media-files/group-video.jpg',
            embedding: aliceEmbedding,
            qualityScore: 0.9,
          },
          {
            id: 'fAlice2',
            mediaUrl: '/media-files/alice-solo.jpg',
            embedding: aliceEmbedding,
            qualityScore: 0.9,
          },
          {
            id: 'fCarolGroup',
            mediaUrl: '/media-files/group-video.jpg',
            embedding: carolEmbedding,
            qualityScore: 0.9,
          },
        ],
        persons: [
          {
            id: 'pAlice',
            name: 'Alice',
            nameSource: 'custom',
            mediaUrls: ['/media-files/group-video.jpg', '/media-files/alice-solo.jpg'],
            faceCount: 2,
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: extraEmbedding }],
      }),
      // Carol's lone face (idx 2) resolved before Alice's own pair (idx
      // 0, 1) — same no-ordering-guarantee reasoning as the test above.
      // extra.jpg (idx 3) is its own unrelated singleton.
      clusterFaces: jest.fn(async () => ({
        ok: true,
        clusters: [
          { memberIdxs: [2], faceCount: 1, centroid: null },
          { memberIdxs: [0, 1], faceCount: 2, centroid: null },
        ],
        noise: [3],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex([{ url: '/media-files/extra.jpg', type: 'image' }]);

    const persons = faceIndexer.getPersons();
    const alice = persons.find((p) => p.id === 'pAlice');
    expect(alice).toBeTruthy();
    expect(alice.name).toBe('Alice');
    expect(alice.mediaUrls.sort()).toEqual([
      '/media-files/alice-solo.jpg',
      '/media-files/group-video.jpg',
    ]);

    const carol = persons.find((p) => p.id !== 'pAlice');
    expect(carol).toBeTruthy();
    expect(carol.name).not.toBe('Alice');
  });

  // CodeRabbit review follow-up: when *every* file in a candidate person's
  // history is currently pinned elsewhere, the person-side denominator
  // (bestPersonUrlCount) hits 0 — and `bestOverlap > 0 / 2` is trivially
  // true for any positive overlap, silently defeating the whole
  // majority check for this one degenerate case.
  test("a person whose entire history is pinned elsewhere can't win an overlap match at all", async () => {
    fs.writeFileSync(path.join(mediaDir, 'only-file.jpg'), 'bytes-only');
    fs.writeFileSync(path.join(mediaDir, 'extra.jpg'), 'bytes-extra');

    const zedEmbedding = new Array(512).fill(0.1);
    const strangerEmbedding = new Array(512).fill(0.4);
    const extraEmbedding = new Array(512).fill(0.7);
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [
          // Zed's only known file, already pinned to him (e.g. by an
          // earlier reassignFace()) — his mediaUrls total is 1, and it's
          // entirely covered by a pinned face.
          {
            id: 'fZedPinned',
            mediaUrl: '/media-files/only-file.jpg',
            personId: 'pZed',
            pinnedPersonId: 'pZed',
            embedding: zedEmbedding,
            qualityScore: 0.9,
          },
          // A second, unrelated person's face detected in that same
          // file — unpinned, so it goes through normal clustering.
          {
            id: 'fStranger',
            mediaUrl: '/media-files/only-file.jpg',
            embedding: strangerEmbedding,
            qualityScore: 0.9,
          },
        ],
        persons: [
          {
            id: 'pZed',
            name: 'Zed',
            nameSource: 'custom',
            mediaUrls: ['/media-files/only-file.jpg'],
            faceCount: 1,
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: extraEmbedding }],
      }),
      // Only fStranger and the newly-detected extra face reach the
      // clusterer (fZedPinned is excluded — it's pinned). fStranger
      // resolves as its own singleton, sharing only-file.jpg with Zed
      // by pure coincidence of both being in that one video.
      clusterFaces: jest.fn(async () => ({
        ok: true,
        clusters: [{ memberIdxs: [0], faceCount: 1, centroid: null }],
        noise: [1],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex([{ url: '/media-files/extra.jpg', type: 'image' }]);

    const persons = faceIndexer.getPersons();
    const zed = persons.find((p) => p.id === 'pZed');
    expect(zed).toBeTruthy();
    expect(zed.name).toBe('Zed');
    expect(zed.mediaUrls).toEqual(['/media-files/only-file.jpg']);
    // The bug: fStranger silently merging into Zed doesn't change his
    // mediaUrls (same file either way) but does bump his face count —
    // this is the assertion that actually catches it.
    expect(zed.count).toBe(1);

    // fStranger must show up as their own person, sharing that one file
    // with Zed rather than having been absorbed into his identity.
    const stranger = persons.find(
      (p) => p.id !== 'pZed' && p.mediaUrls.includes('/media-files/only-file.jpg'),
    );
    expect(stranger).toBeTruthy();
    expect(stranger.name).not.toBe('Zed');
  });
});

describe("rebuildPersons defaults a new person's name to the TikTok handle their video came from", () => {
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
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('handle-known faces are keyed by their own handle, never merged across handles by clustering; handle-less faces still fall back to Person N', async () => {
    // single.jpg: one file, one handle, one new person -> named "@example.creator".
    // multiA.jpg + multiB.jpg: two DIFFERENT handles' faces land in the
    // *same* DBSCAN cluster (simulating the real jumbling bug — two
    // people from different accounts' videos clustering as one person by
    // embedding similarity) -> must still split into two separate
    // handle-keyed persons, not merge or fall back to an ambiguous name.
    // nohandle.jpg: no sourceHandle (e.g. a file dropped into
    // ROLLCALL_MEDIA_DIR directly, not downloaded via /tiktok/download) ->
    // still resolved by clustering, falls back to Person N as before.
    // partialA.jpg (handled) -> its own @carol person; partialB.jpg (no
    // handle) is resolved by clustering same as nohandle.jpg.
    fs.writeFileSync(path.join(mediaDir, 'single.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'multiA.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'multiB.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'nohandle.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'partialA.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'partialB.jpg'), 'bytes');

    const files = [
      {
        url: '/media-files/single.jpg',
        type: 'image',
        sourceHandle: '@example.creator',
      },
      { url: '/media-files/multiA.jpg', type: 'image', sourceHandle: '@alice' },
      { url: '/media-files/multiB.jpg', type: 'image', sourceHandle: '@bob' },
      { url: '/media-files/nohandle.jpg', type: 'image' }, // no sourceHandle at all
      {
        url: '/media-files/partialA.jpg',
        type: 'image',
        sourceHandle: '@carol',
      },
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
      // Accounts and faces without a handle are clustered apart. Every
      // account's face lands in one cluster (the mixed-handle case); each
      // face without a handle is on its own.
      clusterFaces: jest.fn(async (faces) => {
        const all = faces.map((_face, idx) => idx);
        const groups = faces[0].sourceHandle ? [all] : all.map((idx) => [idx]);
        return {
          ok: true,
          clusters: groups.map((memberIdxs) => ({
            memberIdxs,
            faceCount: memberIdxs.length,
            centroid: null,
          })),
          noise: [],
        };
      }),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex(files);

    const persons = faceIndexer.getPersons();
    // single, alice, bob, carol, nohandle, partialB -> 6 distinct persons,
    // not 4: the old test's "ambiguous mixed-handle cluster" and
    // "handle+no-handle cluster" cases no longer collapse into one shared
    // fallback person each.
    expect(persons).toHaveLength(6);
    const byMediaUrl = (url) => persons.find((p) => p.mediaUrls.includes(url));

    expect(byMediaUrl('/media-files/single.jpg').name).toBe('@example.creator');
    expect(byMediaUrl('/media-files/single.jpg').sourceHandles).toEqual(['@example.creator']);

    // The actual bug fix: two handles DBSCAN clustered together must still
    // end up as two separate persons, each named after its own handle.
    expect(byMediaUrl('/media-files/multiA.jpg').name).toBe('@alice');
    expect(byMediaUrl('/media-files/multiB.jpg').name).toBe('@bob');
    expect(byMediaUrl('/media-files/multiA.jpg').id).not.toBe(
      byMediaUrl('/media-files/multiB.jpg').id,
    );
    expect(byMediaUrl('/media-files/multiA.jpg').sourceHandles).toEqual(['@alice']);
    expect(byMediaUrl('/media-files/multiB.jpg').sourceHandles).toEqual(['@bob']);

    expect(byMediaUrl('/media-files/nohandle.jpg').name).toMatch(/^Person \d+$/);
    expect(byMediaUrl('/media-files/nohandle.jpg').sourceHandles).toEqual([]);

    expect(byMediaUrl('/media-files/partialA.jpg').name).toBe('@carol');
    expect(byMediaUrl('/media-files/partialA.jpg').sourceHandles).toEqual(['@carol']);
    expect(byMediaUrl('/media-files/partialA.jpg').id).not.toBe(
      byMediaUrl('/media-files/partialB.jpg').id,
    );
    expect(byMediaUrl('/media-files/partialB.jpg').name).toMatch(/^Person \d+$/);
    expect(byMediaUrl('/media-files/partialB.jpg').sourceHandles).toEqual([]);
  });

  test("a handle owner's identity survives a foreign-handle face being manually pinned onto them", async () => {
    // Regression: recomputePersonFromFaces() (run by reassignFace()/the
    // pinned-face reattach pass) recomputes sourceHandles from a person's
    // *current* full face set — so pinning an @bob face onto @alice's
    // person pushes her sourceHandles to ["@alice", "@bob"]. If the
    // handle-group loop matched old persons by sourceHandles.length === 1,
    // @alice would silently lose her identity (id/name/jid) on the very
    // next rebuild, replaced by a brand-new person for the same handle.
    fs.writeFileSync(path.join(mediaDir, 'alice.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'bob-pinned.jpg'), 'bytes');

    const oldIndexFile = path.join(dataDir, 'rollcall-index.json');
    fs.writeFileSync(
      oldIndexFile,
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        persons: [
          {
            id: 'person_alice',
            name: '@alice',
            nameSource: 'default',
            mediaUrls: ['/media-files/alice.jpg', '/media-files/bob-pinned.jpg'],
            centroid: new Array(512).fill(0.1),
            faceCount: 2,
            identityHandle: '@alice',
            // Contaminated by an earlier pin, exactly as recomputePersonFromFaces()
            // would leave it — this is the field the fix must NOT rely on.
            sourceHandles: ['@alice', '@bob'],
          },
        ],
        faces: [
          {
            id: 'face_alice',
            mediaUrl: '/media-files/alice.jpg',
            embedding: new Array(512).fill(0.1),
            sourceHandle: '@alice',
            personId: 'person_alice',
            pinnedPersonId: null,
          },
          {
            id: 'face_bob_pinned',
            mediaUrl: '/media-files/bob-pinned.jpg',
            embedding: new Array(512).fill(0.7),
            sourceHandle: '@bob',
            personId: 'person_alice',
            pinnedPersonId: 'person_alice',
          },
        ],
        indexed: [],
        indexedUrls: [],
      }),
    );

    // Re-feed alice.jpg this rebuild (a rescan re-detects it same as any
    // other file) — bob-pinned.jpg is NOT re-fed: it's already indexed, so
    // a real rescan wouldn't re-run detection on it either; its pinned face
    // record from the old index carries it into this rebuild via allFaces.
    const files = [{ url: '/media-files/alice.jpg', type: 'image', sourceHandle: '@alice' }];

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn(async () => ({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: new Array(512).fill(0.1) }],
      })),
      clusterFaces: jest.fn(async (faces) => ({
        ok: true,
        clusters: [{ memberIdxs: [0], faceCount: 1, centroid: new Array(512).fill(0.1) }].filter(
          (c) => c.memberIdxs.every((i) => i < faces.length),
        ),
        noise: [],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex(files);

    const persons = faceIndexer.getPersons();
    const alice = persons.find((p) => p.id === 'person_alice');

    // The bug: without identityHandle, this would come back as a
    // brand-new person id/name for @alice instead of the same one.
    expect(alice).toBeTruthy();
    expect(alice.name).toBe('@alice');
    expect(alice.mediaUrls).toEqual(
      expect.arrayContaining(['/media-files/alice.jpg', '/media-files/bob-pinned.jpg']),
    );
  });

  test('a handle-less person survives a handle-bearing face being manually pinned onto them', async () => {
    // Mirror of the previous test, other direction: pinning an @carl face
    // onto an otherwise handle-less person (Pat, a genuine "Person N"
    // default-named identity) pushes her sourceHandles to length 1
    // (["@carl"]) via recomputePersonFromFaces() — even though she's not a
    // handle owner at all. Matching old persons on sourceHandles.length===1
    // would have wrongly excluded her from oldPersonsForClustering, so her
    // own remaining handle-less face could never re-match her again.
    fs.writeFileSync(path.join(mediaDir, 'pat.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'carl-pinned.jpg'), 'bytes');

    const oldIndexFile = path.join(dataDir, 'rollcall-index.json');
    fs.writeFileSync(
      oldIndexFile,
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        persons: [
          {
            id: 'person_pat',
            name: 'Person 1',
            nameSource: 'default',
            mediaUrls: ['/media-files/pat.jpg', '/media-files/carl-pinned.jpg'],
            centroid: new Array(512).fill(0.4),
            faceCount: 2,
            identityHandle: null,
            // Contaminated by an earlier pin, exactly as recomputePersonFromFaces()
            // would leave it — length 1, which the old buggy predicate
            // would have misread as "already a clean handle owner".
            sourceHandles: ['@carl'],
          },
        ],
        faces: [
          {
            id: 'face_carl_pinned',
            mediaUrl: '/media-files/carl-pinned.jpg',
            embedding: new Array(512).fill(0.9),
            sourceHandle: '@carl',
            personId: 'person_pat',
            pinnedPersonId: 'person_pat',
          },
        ],
        indexed: [],
        indexedUrls: [],
      }),
    );

    const files = [{ url: '/media-files/pat.jpg', type: 'image' }]; // no handle

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      // Same embedding as @pat's stored centroid — distance 0, well inside
      // eps, so the embedding-distance phase matches her IF she's actually
      // in the candidate pool.
      detectFaces: jest.fn(async () => ({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: new Array(512).fill(0.4) }],
      })),
      clusterFaces: jest.fn(async (faces) => ({
        ok: true,
        clusters: [{ memberIdxs: [0], faceCount: 1, centroid: new Array(512).fill(0.4) }].filter(
          (c) => c.memberIdxs.every((i) => i < faces.length),
        ),
        noise: [],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex(files);

    const persons = faceIndexer.getPersons();
    const pat = persons.find((p) => p.id === 'person_pat');

    // The bug: without identityHandle-based exclusion, Pat would have been
    // wrongly dropped from the clustering candidate pool and come back as
    // a brand-new person instead of the same "Person 1".
    expect(pat).toBeTruthy();
    expect(pat.name).toBe('Person 1');
    expect(pat.mediaUrls).toEqual(
      expect.arrayContaining(['/media-files/pat.jpg', '/media-files/carl-pinned.jpg']),
    );
  });

  test('an old person that was already a clean single handle is never re-matched by handle-less clustering', async () => {
    // Regression for the back-door contamination path: matchExistingPerson()
    // has no handle awareness, so without excluding handle-keyed old
    // persons from its candidate pool, a handle-less face whose embedding
    // happens to land close to an existing @carol's stored centroid could
    // get matched onto her person id directly via the ordinary
    // embedding-distance phase — re-contaminating an already-clean
    // handle-keyed person with an unrelated stranger's face.
    //
    // Deliberately no carol.jpg in this rebuild's own files: her own face
    // re-matching her own old person (the ordinary, correct case) already
    // claims her id before a handle-less cluster ever gets a turn — that
    // claimed-set ordering would mask the exact bug this covers, so this
    // isolates it by making the handle-less stranger the *only* candidate
    // that ever gets to consider matching her.
    fs.writeFileSync(path.join(mediaDir, 'stranger.jpg'), 'bytes');

    const oldIndexFile = path.join(dataDir, 'rollcall-index.json');
    fs.writeFileSync(
      oldIndexFile,
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        persons: [
          {
            id: 'person_carol',
            name: '@carol',
            nameSource: 'default',
            mediaUrls: ['/media-files/carol.jpg'],
            centroid: new Array(512).fill(0.5),
            faceCount: 1,
            identityHandle: '@carol',
            sourceHandles: ['@carol'],
          },
        ],
        faces: [],
        indexed: [],
        indexedUrls: [],
      }),
    );

    const files = [{ url: '/media-files/stranger.jpg', type: 'image' }]; // no handle

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      // Same embedding as @carol's stored centroid on purpose — distance 0,
      // well inside the default eps — so matchExistingPerson()'s
      // embedding-distance phase would trip if @carol were ever allowed
      // into its candidate pool for this handle-less cluster.
      detectFaces: jest.fn(async () => ({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: new Array(512).fill(0.5) }],
      })),
      clusterFaces: jest.fn(async (faces) => ({
        ok: true,
        clusters: [{ memberIdxs: [0], faceCount: 1, centroid: new Array(512).fill(0.5) }].filter(
          (c) => c.memberIdxs.every((i) => i < faces.length),
        ),
        noise: [],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex(files);

    const persons = faceIndexer.getPersons();
    expect(persons).toHaveLength(1);
    const [stranger] = persons;

    // The bug: without excluding handle-keyed old persons from the
    // clustering candidate pool, this would come back as id "person_carol"
    // with @carol's name/sourceHandles instead of a fresh identity.
    expect(stranger.id).not.toBe('person_carol');
    expect(stranger.name).not.toBe('@carol');
    expect(stranger.mediaUrls).toEqual(['/media-files/stranger.jpg']);
    expect(stranger.sourceHandles).toEqual([]);
  });

  test('reads the handle from file.author.handle too, not just file.sourceHandle', async () => {
    // mediaScanner.js's scanMediaDir() (the /index-faces rescan path) hands
    // indexFile() a nested file.author.handle via mediaMeta.applyMediaMeta()
    // — a different shape than tiktokDownload.js's onDownloaded hook, which
    // sets a flat file.sourceHandle instead (covered by the test above).
    // Both must resolve to the same handle so a rescan doesn't lose
    // attribution a fresh download would have kept.
    fs.writeFileSync(path.join(mediaDir, 'rescanned.jpg'), 'bytes');

    const files = [
      {
        url: '/media-files/rescanned.jpg',
        type: 'image',
        author: { name: 'Example Creator', handle: '@example.creator', avatarUrl: null },
      },
    ];

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn(async () => ({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: new Array(512).fill(0.1) }],
      })),
      clusterFaces: jest.fn(async (faces) => ({
        ok: true,
        clusters: [{ memberIdxs: [0], faceCount: 1, centroid: null }].filter((c) =>
          c.memberIdxs.every((i) => i < faces.length),
        ),
        noise: [],
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex(files);

    const persons = faceIndexer.getPersons();
    expect(persons).toHaveLength(1);
    expect(persons[0].name).toBe('@example.creator');
    expect(persons[0].sourceHandles).toEqual(['@example.creator']);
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
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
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
  // rollcall-index.json fixture (same pattern as the describe blocks above)
  // rather than going through buildIndex()/rebuildPersons(), since this is
  // testing deleteMediaFile()'s own bookkeeping, not clustering.
  function seedIndex() {
    fs.writeFileSync(path.join(mediaDir, 'multi.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'solo-a.jpg'), 'bytes');
    fs.writeFileSync(path.join(mediaDir, 'solo-b.jpg'), 'bytes');

    const facesDir = path.join(dataDir, '.rollcall');
    fs.mkdirSync(facesDir, { recursive: true });
    fs.writeFileSync(path.join(facesDir, 'face-multi.jpg'), 'crop');
    fs.writeFileSync(path.join(facesDir, 'face-solo-a.jpg'), 'crop');
    fs.writeFileSync(path.join(facesDir, 'face-solo-b.jpg'), 'crop');
    fs.writeFileSync(path.join(facesDir, 'personA.jpg'), 'crop');
    fs.writeFileSync(path.join(facesDir, 'personB.jpg'), 'crop');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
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

  test("getPersonWithFaces returns the person plus each of their faces' own crop info", () => {
    seedIndex();
    const faceIndexer = require('../lib/faceIndexer');

    const person = faceIndexer.getPersonWithFaces('personA');
    expect(person).toMatchObject({ id: 'personA', name: 'Alice' });
    expect(person.faces).toEqual([
      {
        id: 'face1',
        cropUrl: '/api/media/face/face-multi.jpg',
        mediaUrl: '/media-files/multi.jpg',
        qualityScore: 0.9,
        pinned: false,
        isCover: false,
      },
      {
        id: 'face2',
        cropUrl: '/api/media/face/face-solo-a.jpg',
        mediaUrl: '/media-files/solo-a.jpg',
        qualityScore: 0.5,
        pinned: false,
        isCover: false,
      },
    ]);
  });

  test('getPersonWithFaces keeps a frameSec of 0 and omits a missing one', () => {
    seedIndex();
    const indexPath = path.join(dataDir, 'rollcall-index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    index.faces[0].frameSec = 0;
    index.faces[1].frameSec = null;
    fs.writeFileSync(indexPath, JSON.stringify(index));
    const faceIndexer = require('../lib/faceIndexer');

    const [atStart, untimed] = faceIndexer.getPersonWithFaces('personA').faces;
    expect(atStart).toMatchObject({ id: 'face1', frameSec: 0 });
    expect(untimed.id).toBe('face2');
    expect(untimed).not.toHaveProperty('frameSec');
  });

  test('getPersonWithFaces returns null for an unknown person id', () => {
    seedIndex();
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.getPersonWithFaces('nope')).toBeNull();
  });

  test('rejectFace removes one face, keeps the person alive on remaining faces, and recomputes their stats/crop', () => {
    const { facesDir } = seedIndex();
    const faceIndexer = require('../lib/faceIndexer');

    const result = faceIndexer.rejectFace('face2'); // personA's solo-a.jpg face
    expect(result).toBe(true);

    const alice = faceIndexer.getPersons().find((p) => p.id === 'personA');
    expect(alice.count).toBe(1);
    // solo-a.jpg dropped from mediaUrls — no remaining face of personA's
    // references it anymore (multi.jpg's face2 has none).
    expect(alice.mediaUrls).toEqual(['/media-files/multi.jpg']);
    expect(faceIndexer.getPersonWithFaces('personA').faces).toEqual([
      {
        id: 'face1',
        cropUrl: '/api/media/face/face-multi.jpg',
        mediaUrl: '/media-files/multi.jpg',
        qualityScore: 0.9,
        pinned: false,
        isCover: false,
      },
    ]);

    // The rejected face's own crop file is gone; the media file itself is
    // untouched — rejectFace removes the detection, not the media.
    expect(fs.existsSync(path.join(facesDir, 'face-solo-a.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(mediaDir, 'solo-a.jpg'))).toBe(true);
  });

  test('portrait ranking beats detector quality for covers only and manual pins win', () => {
    const { facesDir } = seedIndex();
    const { copyBestCrop } = require('../lib/faceIndexer')._private;
    const cover = path.join(facesDir, 'personA.jpg');
    const faces = [
      { cropUrl: '/api/media/face/face-multi.jpg', qualityScore: 0.9, portraitScore: 0.4 },
      { cropUrl: '/api/media/face/face-solo-a.jpg', qualityScore: 0.6, portraitScore: 0.8 },
    ];
    fs.writeFileSync(path.join(facesDir, 'face-solo-a.jpg'), 'clear');
    copyBestCrop('personA', faces);
    expect(fs.readFileSync(cover, 'utf8')).toBe('clear');
    copyBestCrop('personA', faces, faces[0]);
    expect(fs.readFileSync(cover, 'utf8')).toBe('crop');
  });

  // personA's auto-pick is face1 (qualityScore 0.9 beats face2's 0.5) —
  // setFaceCover overrides that with a manual choice.
  test('setFaceCover overrides the auto-picked cover, and toggles back off', () => {
    const { facesDir } = seedIndex();
    const faceIndexer = require('../lib/faceIndexer');

    // Confirm the baseline auto-pick before overriding it.
    expect(faceIndexer.getPersons().find((p) => p.id === 'personA').faceUrl).toBe(
      '/api/media/face/personA.jpg',
    );
    expect(fs.readFileSync(path.join(facesDir, 'personA.jpg'), 'utf8')).toBe('crop'); // copied from face-multi.jpg's crop (face1)

    const result = faceIndexer.setFaceCover('face2'); // the lower-quality face
    expect(result).toEqual({ ok: true, cover: true });

    const faces = faceIndexer.getPersonWithFaces('personA').faces;
    expect(faces.find((f) => f.id === 'face2').isCover).toBe(true);
    expect(faces.find((f) => f.id === 'face1').isCover).toBe(false);
    // Cover crop file now holds face2's bytes (face-solo-a.jpg), not face1's.
    expect(fs.readFileSync(path.join(facesDir, 'personA.jpg'), 'utf8')).toBe(
      fs.readFileSync(path.join(facesDir, 'face-solo-a.jpg'), 'utf8'),
    );

    // Calling it again on the same face clears the override — back to the
    // auto-pick (face1, highest quality score).
    const cleared = faceIndexer.setFaceCover('face2');
    expect(cleared).toEqual({ ok: true, cover: false });
    expect(
      faceIndexer.getPersonWithFaces('personA').faces.find((f) => f.id === 'face2').isCover,
    ).toBe(false);
  });

  test('setFaceCover returns { ok: false } for an unknown face id', () => {
    seedIndex();
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.setFaceCover('nope')).toEqual({ ok: false });
  });

  // Rejecting the face that's currently the manual cover pick must not leave
  // a dangling pin — the person falls back to the auto-pick among what's left.
  test('rejectFace clears a cover pin pointing at the rejected face', () => {
    const { facesDir } = seedIndex();
    const faceIndexer = require('../lib/faceIndexer');

    faceIndexer.setFaceCover('face2');
    expect(faceIndexer.rejectFace('face2')).toBe(true);

    // Only face1 is left — the auto-pick now, with no override lingering.
    expect(fs.readFileSync(path.join(facesDir, 'personA.jpg'), 'utf8')).toBe(
      fs.readFileSync(path.join(facesDir, 'face-multi.jpg'), 'utf8'),
    );
  });

  // seedIndex() gives every face its own distinct mediaUrl — this covers
  // the other branch of rejectFace's mediaUrls filter: two faces of the
  // *same* person sharing one file (e.g. two people's faces both detected
  // in one video frame, twice for personA by coincidence), where rejecting
  // one of them must NOT drop that file from mediaUrls since the other
  // still references it.
  test("keeps a shared mediaUrl in the person's list when another of their faces still references it", () => {
    fs.writeFileSync(path.join(mediaDir, 'multi.jpg'), 'bytes');
    const facesDir = path.join(dataDir, '.rollcall');
    fs.mkdirSync(facesDir, { recursive: true });
    fs.writeFileSync(path.join(facesDir, 'face-multi-x.jpg'), 'crop');
    fs.writeFileSync(path.join(facesDir, 'face-multi-y.jpg'), 'crop');
    fs.writeFileSync(path.join(facesDir, 'personA.jpg'), 'crop');
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: ['hash-multi'],
        indexedUrls: ['/media-files/multi.jpg'],
        faces: [
          {
            id: 'faceX',
            mediaUrl: '/media-files/multi.jpg',
            personId: 'personA',
            embedding: embedding(0.1),
            qualityScore: 0.9,
            cropUrl: '/api/media/face/face-multi-x.jpg',
          },
          {
            id: 'faceY',
            mediaUrl: '/media-files/multi.jpg',
            personId: 'personA',
            embedding: embedding(0.15),
            qualityScore: 0.6,
            cropUrl: '/api/media/face/face-multi-y.jpg',
          },
        ],
        persons: [
          {
            id: 'personA',
            name: 'Alice',
            faceUrl: '/api/media/face/personA.jpg',
            mediaUrls: ['/media-files/multi.jpg'],
            faceCount: 2,
          },
        ],
      }),
    );
    const faceIndexer = require('../lib/faceIndexer');

    const result = faceIndexer.rejectFace('faceY');
    expect(result).toBe(true);

    const alice = faceIndexer.getPersons().find((p) => p.id === 'personA');
    expect(alice.count).toBe(1);
    expect(alice.mediaUrls).toEqual(['/media-files/multi.jpg']);
  });

  test('rejectFace removes the person entirely (and their face crop) when their last face is rejected', () => {
    const { facesDir } = seedIndex();
    const faceIndexer = require('../lib/faceIndexer');

    const result = faceIndexer.rejectFace('face3'); // personB's only face
    expect(result).toBe(true);
    expect(faceIndexer.getPersons().map((p) => p.id)).toEqual(['personA']);
    expect(fs.existsSync(path.join(facesDir, 'personB.jpg'))).toBe(false);
  });

  test('rejectFace returns false for an unknown face id, without touching the index', () => {
    seedIndex();
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.rejectFace('nope')).toBe(false);
    expect(faceIndexer.getPersons()).toHaveLength(2);
  });

  test("reassignFace moves a face to a different person, updating both persons' stats/mediaUrls and pinning it", () => {
    seedIndex();
    const faceIndexer = require('../lib/faceIndexer');

    const result = faceIndexer.reassignFace('face2', 'personB'); // was personA's solo-a.jpg face
    expect(result).toBe(true);

    const persons = faceIndexer.getPersons();
    const alice = persons.find((p) => p.id === 'personA');
    const bob = persons.find((p) => p.id === 'personB');
    expect(alice.count).toBe(1);
    expect(alice.mediaUrls).toEqual(['/media-files/multi.jpg']);
    expect(bob.count).toBe(2);
    expect(bob.mediaUrls.sort()).toEqual(['/media-files/solo-a.jpg', '/media-files/solo-b.jpg']);

    const bobFaces = faceIndexer.getPersonWithFaces('personB').faces;
    expect(bobFaces.map((f) => f.id).sort()).toEqual(['face2', 'face3']);
  });

  test('reassignFace removes the old person entirely when it was their last face', () => {
    const { facesDir } = seedIndex();
    const faceIndexer = require('../lib/faceIndexer');

    const result = faceIndexer.reassignFace('face3', 'personA'); // personB's only face
    expect(result).toBe(true);
    expect(faceIndexer.getPersons().map((p) => p.id)).toEqual(['personA']);
    expect(fs.existsSync(path.join(facesDir, 'personB.jpg'))).toBe(false);
  });

  test('reassignFace returns false for an unknown face id or an unknown target person id', () => {
    seedIndex();
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.reassignFace('nope', 'personB')).toBe(false);
    expect(faceIndexer.reassignFace('face1', 'nope')).toBe(false);
    // Neither call touched anything.
    expect(faceIndexer.getPersons()).toHaveLength(2);
  });

  test('unpinFace clears a manual reassignment without moving the face back', () => {
    seedIndex();
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.reassignFace('face2', 'personB');

    expect(faceIndexer.unpinFace('face2')).toBe(true);
    // Still with personB right now — unpinning only affects the *next*
    // rescan's clustering, it doesn't itself recluster anything.
    expect(faceIndexer.getPersonWithFaces('personB').faces.map((f) => f.id)).toContain('face2');
  });

  test('unpinFace returns false for an unknown face id or a face that was never pinned', () => {
    seedIndex();
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.unpinFace('nope')).toBe(false);
    expect(faceIndexer.unpinFace('face1')).toBe(false); // never reassigned
  });
});

// buildIndex spends minutes awaiting the sidecar between loading the index
// and writing it back. Anything the user does to rollcall-index.json in that
// window (renaming a person from the UI, deleting a media file) used to be
// silently overwritten by the scan's stale in-memory copy on save.
describe('buildIndex does not clobber edits made while it was running', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-race-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-race-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  const embeddingFor = (n) => new Array(512).fill(n);
  const hashOf = (rel) => crypto.createHash('sha1').update(rel).digest('hex');

  function mockSidecar(detectImpl) {
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn(detectImpl),
      // One cluster per face, no centroid — matchExistingPerson then
      // matches by mediaUrl overlap, which is what carries an existing
      // person's name forward.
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
  }

  test('a rename and dismissal that land mid-scan survive the scan writing the index back', async () => {
    fs.writeFileSync(path.join(mediaDir, 'a.jpg'), 'bytes-a');
    fs.writeFileSync(path.join(mediaDir, 'b.jpg'), 'bytes-b');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('a.jpg')],
        indexedUrls: ['/media-files/a.jpg'],
        faces: [
          {
            id: 'faceA',
            mediaUrl: '/media-files/a.jpg',
            x: 0,
            y: 0,
            w: 10,
            h: 10,
            score: 0.9,
            qualityScore: 0.9,
            embedding: embeddingFor(0.1),
            personId: 'personA',
          },
        ],
        persons: [
          {
            id: 'personA',
            name: 'Person 1',
            nameSource: 'default',
            mediaUrls: ['/media-files/a.jpg'],
            centroid: embeddingFor(0.1),
            faceCount: 1,
          },
        ],
      }),
    );

    let faceIndexer;
    // The user hits "rename" from the UI while b.jpg is being detected.
    mockSidecar(async () => {
      faceIndexer.renamePerson('personA', 'Alice');
      faceIndexer.dismissDuplicatePersonSuggestion('personA', 'personB');
      return {
        ok: true,
        faces: [
          {
            x: 0,
            y: 0,
            w: 10,
            h: 10,
            score: 0.9,
            embedding: embeddingFor(0.2),
          },
        ],
      };
    });
    faceIndexer = require('../lib/faceIndexer');

    await faceIndexer.buildIndex([
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
    ]);

    const personA = faceIndexer.getPersons().find((p) => p.id === 'personA');
    expect(personA.name).toBe('Alice');
    expect(faceIndexer._private.loadIndex().ignoredDuplicatePairs).toContain('personA:personB');
  });

  test('a media file deleted mid-scan is not resurrected by the scan', async () => {
    fs.writeFileSync(path.join(mediaDir, 'doomed.jpg'), 'bytes-d');
    fs.writeFileSync(path.join(mediaDir, 'b.jpg'), 'bytes-b');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('doomed.jpg')],
        indexedUrls: ['/media-files/doomed.jpg'],
        faces: [
          {
            id: 'faceD',
            mediaUrl: '/media-files/doomed.jpg',
            x: 0,
            y: 0,
            w: 10,
            h: 10,
            score: 0.9,
            qualityScore: 0.9,
            embedding: embeddingFor(0.1),
            personId: 'personD',
          },
        ],
        persons: [
          {
            id: 'personD',
            name: 'Person 1',
            nameSource: 'default',
            mediaUrls: ['/media-files/doomed.jpg'],
            centroid: embeddingFor(0.1),
            faceCount: 1,
          },
        ],
      }),
    );

    let faceIndexer;
    mockSidecar(async () => {
      faceIndexer.deleteMediaFile('/media-files/doomed.jpg');
      return {
        ok: true,
        faces: [
          {
            x: 0,
            y: 0,
            w: 10,
            h: 10,
            score: 0.9,
            embedding: embeddingFor(0.2),
          },
        ],
      };
    });
    faceIndexer = require('../lib/faceIndexer');

    await faceIndexer.buildIndex([
      { url: '/media-files/doomed.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
    ]);

    const coverage = faceIndexer.getFaceCoverage();
    expect(coverage.indexed).not.toContain('/media-files/doomed.jpg');
    expect(coverage.detected).not.toContain('/media-files/doomed.jpg');
    expect(faceIndexer.getPersons().map((p) => p.id)).not.toContain('personD');
  });

  test('a file deleted after its own detection is not written into the index', async () => {
    fs.writeFileSync(path.join(mediaDir, 'vanishing.jpg'), 'bytes-v');

    let faceIndexer;
    mockSidecar(async () => {
      const faces = [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingFor(0.3) }];
      faceIndexer.deleteMediaFile('/media-files/vanishing.jpg');
      return { ok: true, faces };
    });
    faceIndexer = require('../lib/faceIndexer');

    await faceIndexer.buildIndex([{ url: '/media-files/vanishing.jpg', type: 'image' }]);

    const coverage = faceIndexer.getFaceCoverage();
    expect(coverage.indexed).not.toContain('/media-files/vanishing.jpg');
    expect(coverage.detected).not.toContain('/media-files/vanishing.jpg');
  });
});

describe('buildIndex return value distinguishes busy / fatal / skipped-file outcomes', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-ret-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-ret-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('a permanently-rejected file is a successful, non-retryable run', async () => {
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: false,
        error: 'image_decode_failed',
        status: 400,
      }),
      clusterFaces: jest.fn(),
    }));
    fs.writeFileSync(path.join(mediaDir, 'corrupt.jpg'), 'bytes');

    const faceIndexer = require('../lib/faceIndexer');
    const result = await faceIndexer.buildIndex([
      { url: '/media-files/corrupt.jpg', type: 'image' },
    ]);

    expect(result.ok).toBe(true);
    expect(result.retryable).toBe(false);
    expect(result.skipped).toEqual([
      {
        url: '/media-files/corrupt.jpg',
        reason: 'image_decode_failed',
        transient: false,
      },
    ]);
  });

  test('a transiently-failed file makes the run retryable', async () => {
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({ ok: false, error: 'timeout' }),
      clusterFaces: jest.fn(),
    }));
    fs.writeFileSync(path.join(mediaDir, 'slow.jpg'), 'bytes');

    const faceIndexer = require('../lib/faceIndexer');
    const result = await faceIndexer.buildIndex([{ url: '/media-files/slow.jpg', type: 'image' }]);

    expect(result.ok).toBe(true);
    expect(result.retryable).toBe(true);
  });

  test('an unreachable sidecar is a fatal, retryable failure', async () => {
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: false, error: 'ECONNREFUSED' }),
      detectFaces: jest.fn(),
      clusterFaces: jest.fn(),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    const result = await faceIndexer.buildIndex([]);

    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.error).toMatch(/Sidecar unreachable/);
  });

  test('a concurrent call reports busy rather than looking like a failure', async () => {
    let releaseHealth;
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn(
        () =>
          new Promise((resolve) => {
            releaseHealth = () => resolve({ ok: true });
          }),
      ),
      detectFaces: jest.fn(),
      clusterFaces: jest.fn(),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    const first = faceIndexer.buildIndex([]);
    await Promise.resolve();

    const second = await faceIndexer.buildIndex([]);
    expect(second).toEqual({ ok: false, busy: true });

    releaseHealth();
    await first;
  });
});

describe('mergePerson keeps faceCount consistent with the faces actually held', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-merge-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-merge-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('a stale faceCount on either side does not inflate the merged total', () => {
    const embeddingFor = (n) => new Array(512).fill(n);
    const face = (id, mediaUrl, personId, n) => ({
      id,
      mediaUrl,
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      score: 0.9,
      qualityScore: 0.9,
      embedding: embeddingFor(n),
      personId,
    });

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [
          face('f1', '/media-files/a.jpg', 'target', 0.1),
          face('f2', '/media-files/b.jpg', 'source', 0.2),
        ],
        persons: [
          // faceCount deliberately inflated (as it drifts after
          // repeated merges) — the merged person must report the
          // two faces it actually holds, not 9 + 4.
          {
            id: 'target',
            name: 'Target',
            mediaUrls: ['/media-files/a.jpg'],
            centroid: embeddingFor(0.1),
            faceCount: 9,
          },
          {
            id: 'source',
            name: 'Source',
            mediaUrls: ['/media-files/b.jpg'],
            centroid: embeddingFor(0.2),
            faceCount: 4,
          },
        ],
      }),
    );

    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.mergePerson('source', 'target')).toBe(true);

    const persons = faceIndexer.getPersons();
    expect(persons).toHaveLength(1);
    expect(persons[0].count).toBe(2);
  });
});

// A scan that detects nothing new never reaches the clustering step, so
// persons are carried over verbatim from the index — including their
// mediaUrls. Files removed straight out of ROLLCALL_MEDIA_DIR (not via
// deleteMediaFile) have to be cleaned up on the way through, or the UI keeps
// offering broken <img>/<video> tiles forever.
describe('buildIndex self-heals an index referencing files deleted outside the API', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-heal-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-heal-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('drops the vanished file from coverage and from the persons that referenced it', async () => {
    const embeddingFor = (n) => new Array(512).fill(n);
    const hashOf = (rel) => crypto.createHash('sha1').update(rel).digest('hex');
    const face = (id, rel, personId, n) => ({
      id,
      mediaUrl: `/media-files/${rel}`,
      x: 0,
      y: 0,
      w: 10,
      h: 10,
      score: 0.9,
      qualityScore: 0.9,
      embedding: embeddingFor(n),
      personId,
    });

    // kept.jpg exists; gone.jpg was deleted straight out of the media dir.
    fs.writeFileSync(path.join(mediaDir, 'kept.jpg'), 'bytes-k');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('kept.jpg'), hashOf('gone.jpg')],
        indexedUrls: ['/media-files/kept.jpg', '/media-files/gone.jpg'],
        faces: [
          face('f1', 'kept.jpg', 'shared', 0.1),
          face('f2', 'gone.jpg', 'shared', 0.1),
          face('f3', 'gone.jpg', 'orphaned', 0.9),
        ],
        persons: [
          {
            id: 'shared',
            name: 'Shared',
            nameSource: 'custom',
            mediaUrls: ['/media-files/kept.jpg', '/media-files/gone.jpg'],
            centroid: embeddingFor(0.1),
            faceCount: 2,
          },
          {
            id: 'orphaned',
            name: 'Orphaned',
            nameSource: 'custom',
            mediaUrls: ['/media-files/gone.jpg'],
            centroid: embeddingFor(0.9),
            faceCount: 1,
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      // Nothing new to scan — both files are already in `indexed`, so
      // detection (and therefore clustering) never runs.
      detectFaces: jest.fn(),
      clusterFaces: jest.fn(),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    const faceSidecar = require('../lib/faceSidecarClient');

    await faceIndexer.buildIndex([{ url: '/media-files/kept.jpg', type: 'image' }]);

    expect(faceSidecar.detectFaces).not.toHaveBeenCalled();
    expect(faceSidecar.clusterFaces).not.toHaveBeenCalled();

    const coverage = faceIndexer.getFaceCoverage();
    expect(coverage.indexed).toEqual(['/media-files/kept.jpg']);
    expect(coverage.detected).toEqual(['/media-files/kept.jpg']);

    const persons = faceIndexer.getPersons();
    expect(persons.map((p) => p.id)).toEqual(['shared']); // 'orphaned' had nothing left
    expect(persons[0].mediaUrls).toEqual(['/media-files/kept.jpg']);
    expect(persons[0].count).toBe(1);
  });
});

// The prune only ever probed files it reached via a face or an indexedUrls
// entry. A person mediaUrl in neither — a legacy index (no indexedUrls) whose
// face for that file was dropped by loadIndex for a malformed embedding —
// went unchecked and was kept regardless of whether the file still existed.
describe('buildIndex prunes a dead person mediaUrl reachable from nothing else', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-orphan-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-orphan-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('drops it and persists the change', async () => {
    const embeddingFor = (n) => new Array(512).fill(n);
    const hashOf = (rel) => crypto.createHash('sha1').update(rel).digest('hex');

    fs.writeFileSync(path.join(mediaDir, 'kept.jpg'), 'bytes-k');

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('kept.jpg')],
        // No entry for gone.jpg — a legacy index predating indexedUrls,
        // and the backfill can't add one (the file isn't in the scan).
        indexedUrls: ['/media-files/kept.jpg'],
        faces: [
          {
            id: 'f1',
            mediaUrl: '/media-files/kept.jpg',
            x: 0,
            y: 0,
            w: 10,
            h: 10,
            score: 0.9,
            qualityScore: 0.9,
            embedding: embeddingFor(0.1),
            personId: 'p1',
          },
          // gone.jpg's only face has a malformed embedding, so
          // loadIndex drops it before the prune ever sees it.
          {
            id: 'f2',
            mediaUrl: '/media-files/gone.jpg',
            x: 0,
            y: 0,
            w: 10,
            h: 10,
            score: 0.9,
            qualityScore: 0.9,
            embedding: [1, 2, 3],
            personId: 'p1',
          },
        ],
        persons: [
          {
            id: 'p1',
            name: 'Someone',
            nameSource: 'custom',
            mediaUrls: ['/media-files/kept.jpg', '/media-files/gone.jpg'],
            centroid: embeddingFor(0.1),
            faceCount: 2,
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn(),
      clusterFaces: jest.fn(),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    const faceSidecar = require('../lib/faceSidecarClient');

    // Nothing new to scan, so neither detection nor clustering runs —
    // the prune is the only thing that can clean this up.
    await faceIndexer.buildIndex([{ url: '/media-files/kept.jpg', type: 'image' }]);
    expect(faceSidecar.detectFaces).not.toHaveBeenCalled();
    expect(faceSidecar.clusterFaces).not.toHaveBeenCalled();

    const persisted = require('../lib/sqliteStore').read('face-index');
    expect(persisted.persons).toHaveLength(1);
    expect(persisted.persons[0].mediaUrls).toEqual(['/media-files/kept.jpg']);
    expect(persisted.persons[0].faceCount).toBe(1);
  });
});

describe('favorites', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fav-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fav-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('getFavorites returns empty array by default', () => {
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.getFavorites()).toEqual([]);
  });

  test('toggleFavorite adds and removes a URL', () => {
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.toggleFavorite('/media-files/photo.jpg')).toBe(true);
    expect(faceIndexer.getFavorites()).toContain('/media-files/photo.jpg');
    expect(faceIndexer.toggleFavorite('/media-files/photo.jpg')).toBe(false);
    expect(faceIndexer.getFavorites()).not.toContain('/media-files/photo.jpg');
  });

  test('isFavorite reflects current state', () => {
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.isFavorite('/media-files/photo.jpg')).toBe(false);
    faceIndexer.toggleFavorite('/media-files/photo.jpg');
    expect(faceIndexer.isFavorite('/media-files/photo.jpg')).toBe(true);
  });

  test('toggleFavorite rejects invalid URLs', () => {
    const faceIndexer = require('../lib/faceIndexer');
    // null, not false — false means a valid url was just unfavorited, a
    // different outcome from "this input was rejected outright" (see
    // lib/faceRoutes.js's POST /favorites, which 400s only on null).
    expect(faceIndexer.toggleFavorite('not-a-url')).toBeNull();
  });

  test('toggleFavorite persists to SQLite', () => {
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.toggleFavorite('/media-files/photo.jpg');
    faceIndexer.toggleFavorite('/media-files/photo2.jpg');
    const persisted = require('../lib/sqliteStore').read('face-index');
    expect(persisted.favorites).toEqual(['/media-files/photo.jpg', '/media-files/photo2.jpg']);
  });

  test('deleteMediaFile removes favorites for the deleted file', () => {
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.toggleFavorite('/media-files/photo.jpg');
    faceIndexer.toggleFavorite('/media-files/photo2.jpg');
    faceIndexer.deleteMediaFile('/media-files/photo.jpg');
    expect(faceIndexer.getFavorites()).toEqual(['/media-files/photo2.jpg']);
  });

  testWithBunPort('favorites survive a rebuildIndex', async () => {
    const faceSidecar = require('../lib/faceSidecarClient');
    faceSidecar.detectFaces = jest.fn().mockResolvedValue({
      ok: true,
      faces: [
        {
          x: 100,
          y: 150,
          w: 120,
          h: 160,
          score: 0.9,
          embedding: new Array(512).fill(0.1),
        },
      ],
    });
    faceSidecar.clusterFaces = jest.fn().mockResolvedValue({ ok: true, clusters: [], noise: [0] });

    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.toggleFavorite('/media-files/photo.jpg');
    // Not awaiting buildIndex() here used to let this assertion run before
    // its (single-threaded but still async, via the detect/cluster awaits)
    // commit ever happened — the test passed for the wrong reason, never
    // actually exercising the working-index reconstruction that dropped
    // favorites (see buildIndex()'s commit block).
    await faceIndexer.buildIndex([{ url: '/media-files/photo.jpg', type: 'image' }]);
    expect(faceIndexer.getFavorites()).toContain('/media-files/photo.jpg');

    const persisted = require('../lib/sqliteStore').read('face-index');
    expect(persisted.favorites).toContain('/media-files/photo.jpg');
  });
});

describe('person-level favorites', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-favp-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-favp-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function seedIndex(persons) {
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [],
        persons,
      }),
    );
  }

  test('toggleFavoritePerson adds and removes a person id', () => {
    seedIndex([{ id: 'p1', name: 'Alice', mediaUrls: [] }]);
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.toggleFavoritePerson('p1')).toBe(true);
    expect(faceIndexer.getFavoritePersonIds()).toEqual(['p1']);
    expect(faceIndexer.toggleFavoritePerson('p1')).toBe(false);
    expect(faceIndexer.getFavoritePersonIds()).toEqual([]);
  });

  test('toggleFavoritePerson returns null for an unknown id, without creating an entry', () => {
    seedIndex([{ id: 'p1', name: 'Alice', mediaUrls: [] }]);
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.toggleFavoritePerson('nope')).toBeNull();
    expect(faceIndexer.getFavoritePersonIds()).toEqual([]);
  });

  test('isFavoritePerson reflects current state', () => {
    seedIndex([{ id: 'p1', name: 'Alice', mediaUrls: [] }]);
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.isFavoritePerson('p1')).toBe(false);
    faceIndexer.toggleFavoritePerson('p1');
    expect(faceIndexer.isFavoritePerson('p1')).toBe(true);
  });

  test('getPersons()/getPersonWithFaces() expose favorite:true only for favorited persons', () => {
    seedIndex([
      { id: 'p1', name: 'Alice', mediaUrls: [] },
      { id: 'p2', name: 'Bob', mediaUrls: [] },
    ]);
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.toggleFavoritePerson('p1');

    const persons = faceIndexer.getPersons();
    expect(persons.find((p) => p.id === 'p1').favorite).toBe(true);
    expect(persons.find((p) => p.id === 'p2').favorite).toBe(false);

    expect(faceIndexer.getPersonWithFaces('p1').favorite).toBe(true);
    expect(faceIndexer.getPersonWithFaces('p2').favorite).toBe(false);
  });

  test('deletePerson removes them from favoritePersons', () => {
    seedIndex([{ id: 'p1', name: 'Alice', mediaUrls: [] }]);
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.toggleFavoritePerson('p1');
    faceIndexer.deletePerson('p1');
    expect(faceIndexer.getFavoritePersonIds()).toEqual([]);
  });

  test("mergePerson carries a favorited source's favorite onto the target", () => {
    seedIndex([
      { id: 'source', name: 'Alice', mediaUrls: ['/media-files/a.jpg'] },
      { id: 'target', name: 'Bob', mediaUrls: ['/media-files/b.jpg'] },
    ]);
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.toggleFavoritePerson('source');
    faceIndexer.mergePerson('source', 'target');
    expect(faceIndexer.getFavoritePersonIds()).toEqual(['target']);
  });

  test("mergePerson doesn't touch favoritePersons when neither side was favorited", () => {
    seedIndex([
      { id: 'source', name: 'Alice', mediaUrls: ['/media-files/a.jpg'] },
      { id: 'target', name: 'Bob', mediaUrls: ['/media-files/b.jpg'] },
    ]);
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.mergePerson('source', 'target');
    expect(faceIndexer.getFavoritePersonIds()).toEqual([]);
  });

  test('favoritePersons persists to SQLite', () => {
    seedIndex([{ id: 'p1', name: 'Alice', mediaUrls: [] }]);
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.toggleFavoritePerson('p1');
    const persisted = require('../lib/sqliteStore').read('face-index');
    expect(persisted.favoritePersons).toEqual(['p1']);
  });

  test('ignored duplicate pairs survive a normal index reload', () => {
    seedIndex([{ id: 'p1', name: 'Alice', mediaUrls: [] }]);
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.dismissDuplicatePersonSuggestion('p1', 'p2')).toBe(true);

    jest.resetModules();
    const reloaded = require('../lib/faceIndexer');
    expect(reloaded._private.loadIndex().ignoredDuplicatePairs).toEqual(['p1:p2']);
  });

  testWithBunPort(
    "a favorited person survives a rebuild that re-matches them, but is pruned if the id doesn't survive it",
    async () => {
      seedIndex([
        {
          id: 'p1',
          name: '@alice',
          mediaUrls: ['/media-files/alice.jpg'],
          identityHandle: '@alice',
          sourceHandles: ['@alice'],
          faceCount: 1,
        },
      ]);
      fs.writeFileSync(path.join(mediaDir, 'alice.jpg'), 'bytes');

      const faceIndexer = require('../lib/faceIndexer');
      faceIndexer.toggleFavoritePerson('p1');

      const faceSidecar = require('../lib/faceSidecarClient');
      faceSidecar.health = jest.fn().mockResolvedValue({ ok: true });
      faceSidecar.detectFaces = jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: new Array(512).fill(0.1) }],
      });
      faceSidecar.clusterFaces = jest.fn().mockResolvedValue({ ok: true, clusters: [], noise: [] });

      await faceIndexer.buildIndex([
        { url: '/media-files/alice.jpg', type: 'image', sourceHandle: '@alice' },
      ]);

      // p1's own identityHandle re-matches her onto the same id via the
      // handle-group loop — favorite survives.
      const persons = faceIndexer.getPersons();
      expect(persons).toHaveLength(1);
      expect(persons[0].id).toBe('p1');
      expect(persons[0].favorite).toBe(true);
    },
  );
});

describe('writeFaceCrop produces a real cover-fit thumbnail', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const sharp = require('sharp');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  // Regression coverage for the canvas → sharp swap: a detected face must
  // still come out as a real, correctly-sized JPEG crop on disk, not just
  // a URL string. A previous implementation could pass every other test
  // in this file (they all inject cropUrl directly into fixtures) while
  // silently producing garbage or nothing here.
  test('a detected face is written to disk as a 320x320 JPEG', async () => {
    const imgPath = path.join(mediaDir, 'photo.jpg');
    await sharp({
      create: {
        width: 400,
        height: 600,
        channels: 3,
        background: { r: 200, g: 150, b: 150 },
      },
    })
      .jpeg()
      .toFile(imgPath);

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [
          {
            x: 100,
            y: 150,
            w: 120,
            h: 160,
            score: 0.9,
            embedding: new Array(512).fill(0.1),
          },
        ],
      }),
      clusterFaces: jest.fn().mockResolvedValue({ ok: true, clusters: [], noise: [0] }),
    }));

    const faceIndexer = require('../lib/faceIndexer');
    await faceIndexer.buildIndex([{ url: '/media-files/photo.jpg', type: 'image' }]);

    const coverage = faceIndexer.getFaceCoverage();
    expect(coverage.detected).toContain('/media-files/photo.jpg');
    const [stored] = faceIndexer._private.loadIndex(['faces']).faces;
    expect(stored.portraitScore).toBeGreaterThan(0);
    expect(stored.qualityScore).toBe(faceIndexer.computeFaceQualityScore(stored));

    const cropFiles = fs
      .readdirSync(path.join(dataDir, '.rollcall'))
      .filter((f) => f.endsWith('.jpg'));
    expect(cropFiles.length).toBeGreaterThan(0);

    const cropMeta = await sharp(path.join(dataDir, '.rollcall', cropFiles[0])).metadata();
    expect(cropMeta.width).toBe(320);
    expect(cropMeta.height).toBe(320);
    expect(cropMeta.format).toBe('jpeg');
  });
});

describe('deleteMediaFiles batch delete', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-batch-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-batch-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  test('deletes multiple files and returns aggregate result', () => {
    fs.writeFileSync(path.join(mediaDir, 'a.jpg'), 'bytes-a');
    fs.writeFileSync(path.join(mediaDir, 'b.jpg'), 'bytes-b');
    fs.writeFileSync(path.join(mediaDir, 'c.jpg'), 'bytes-c');

    const embedding = (fill) => Array(512).fill(fill);
    fs.mkdirSync(path.join(dataDir, '.rollcall'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: ['hash-a', 'hash-b', 'hash-c'],
        indexedUrls: ['/media-files/a.jpg', '/media-files/b.jpg', '/media-files/c.jpg'],
        faces: [
          {
            id: 'f1',
            mediaUrl: '/media-files/a.jpg',
            personId: 'p1',
            embedding: embedding(0.1),
            qualityScore: 0.9,
            cropUrl: '/api/media/face/f1.jpg',
          },
          {
            id: 'f2',
            mediaUrl: '/media-files/b.jpg',
            personId: 'p1',
            embedding: embedding(0.2),
            qualityScore: 0.9,
            cropUrl: '/api/media/face/f2.jpg',
          },
          {
            id: 'f3',
            mediaUrl: '/media-files/c.jpg',
            personId: 'p2',
            embedding: embedding(0.3),
            qualityScore: 0.9,
            cropUrl: '/api/media/face/f3.jpg',
          },
        ],
        persons: [
          {
            id: 'p1',
            name: 'Alice',
            mediaUrls: ['/media-files/a.jpg', '/media-files/b.jpg'],
            faceCount: 2,
          },
          {
            id: 'p2',
            name: 'Bob',
            mediaUrls: ['/media-files/c.jpg'],
            faceCount: 1,
          },
        ],
      }),
    );

    const faceIndexer = require('../lib/faceIndexer');
    const result = faceIndexer.deleteMediaFiles(['/media-files/a.jpg', '/media-files/c.jpg']);

    expect(result.ok).toBe(true);
    expect(result.deleted).toBe(2);
    expect(result.total).toBe(2);
    expect(result.results).toHaveLength(2);
    expect(result.results.every((r) => r.ok)).toBe(true);
    expect(result.results.map((r) => r.url)).toEqual(['/media-files/a.jpg', '/media-files/c.jpg']);

    const persons = faceIndexer.getPersons();
    expect(persons.map((p) => p.id)).toEqual(['p1']);
    expect(faceIndexer.getFaceCoverage().indexed).toEqual(['/media-files/b.jpg']);
  });

  test('returns error when urls is not an array', () => {
    const faceIndexer = require('../lib/faceIndexer');
    const result = faceIndexer.deleteMediaFiles('not-an-array');
    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
  });

  test('returns error when urls is empty', () => {
    const faceIndexer = require('../lib/faceIndexer');
    const result = faceIndexer.deleteMediaFiles([]);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
  });

  test('handles a mix of valid and invalid URLs gracefully', () => {
    fs.writeFileSync(path.join(mediaDir, 'a.jpg'), 'bytes-a');
    fs.writeFileSync(path.join(mediaDir, 'b.jpg'), 'bytes-b');

    const embedding = (fill) => Array(512).fill(fill);
    fs.mkdirSync(path.join(dataDir, '.rollcall'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: ['hash-a', 'hash-b'],
        indexedUrls: ['/media-files/a.jpg', '/media-files/b.jpg'],
        faces: [
          {
            id: 'f1',
            mediaUrl: '/media-files/a.jpg',
            personId: 'p1',
            embedding: embedding(0.1),
            qualityScore: 0.9,
            cropUrl: '/api/media/face/f1.jpg',
          },
          {
            id: 'f2',
            mediaUrl: '/media-files/b.jpg',
            personId: 'p1',
            embedding: embedding(0.2),
            qualityScore: 0.9,
            cropUrl: '/api/media/face/f2.jpg',
          },
        ],
        persons: [
          {
            id: 'p1',
            name: 'Alice',
            mediaUrls: ['/media-files/a.jpg', '/media-files/b.jpg'],
            faceCount: 2,
          },
        ],
      }),
    );

    const faceIndexer = require('../lib/faceIndexer');
    const result = faceIndexer.deleteMediaFiles([
      '/media-files/a.jpg',
      '/media-files/nonexistent.jpg',
    ]);

    expect(result.ok).toBe(true);
    expect(result.total).toBe(2);
    expect(result.results[0].ok).toBe(true);
    expect(result.results[1].ok).toBe(true);
  });
});

// mergePerson() moves personId immediately but never touches
// face.sourceHandle — before mergedHandleAliases, a merged-away handle's
// faces would regroup into a brand new person for that handle on the very
// next rebuild, silently undoing the merge. See the handle-first-identity
// memory note this closes.
describe('mergePerson survives a rebuild for handle-keyed persons', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-merge-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-merge-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  const hashOf = (rel) => require('crypto').createHash('sha1').update(rel).digest('hex');

  test("merging two handle-keyed persons keeps both handles' faces on one person after a rescan", async () => {
    fs.writeFileSync(path.join(mediaDir, 'alice.jpg'), 'bytes-alice');
    fs.writeFileSync(path.join(mediaDir, 'bob.jpg'), 'bytes-bob');
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'bytes-new'); // forces a real rebuild

    const embeddingA = new Array(512).fill(0.1);
    const embeddingB = new Array(512).fill(0.9);
    const embeddingNew = new Array(512).fill(0.5);

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('alice.jpg'), hashOf('bob.jpg')],
        indexedUrls: ['/media-files/alice.jpg', '/media-files/bob.jpg'],
        faces: [
          {
            id: 'fA',
            mediaUrl: '/media-files/alice.jpg',
            personId: 'personAlice',
            embedding: embeddingA,
            qualityScore: 0.9,
            sourceHandle: '@alice',
          },
          {
            id: 'fB',
            mediaUrl: '/media-files/bob.jpg',
            personId: 'personBob',
            embedding: embeddingB,
            qualityScore: 0.9,
            sourceHandle: '@bob',
          },
        ],
        persons: [
          {
            id: 'personAlice',
            name: '@alice',
            nameSource: 'default',
            mediaUrls: ['/media-files/alice.jpg'],
            centroid: embeddingA,
            faceCount: 1,
            identityHandle: '@alice',
            sourceHandles: ['@alice'],
          },
          {
            id: 'personBob',
            name: '@bob',
            nameSource: 'default',
            mediaUrls: ['/media-files/bob.jpg'],
            centroid: embeddingB,
            faceCount: 1,
            identityHandle: '@bob',
            sourceHandles: ['@bob'],
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
      }),
      // Everyone as noise/singletons — handle-known faces never reach the
      // clusterer's *identity* decision either way (see handleGroups), this
      // just needs to satisfy the call.
      clusterFaces: jest.fn(async (faces) => ({
        ok: true,
        clusters: [],
        noise: faces.map((_, i) => i),
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');

    expect(faceIndexer.mergePerson('personBob', 'personAlice')).toBe(true);
    expect(faceIndexer.getPersons().find((p) => p.id === 'personBob')).toBeUndefined();

    await faceIndexer.buildIndex([
      { url: '/media-files/alice.jpg', type: 'image', sourceHandle: '@alice' },
      { url: '/media-files/bob.jpg', type: 'image', sourceHandle: '@bob' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    const persons = faceIndexer.getPersons();
    // The merge must not have silently undone itself — no fresh "@bob"
    // person reappeared.
    expect(persons.find((p) => p.name === '@bob')).toBeUndefined();
    expect(persons.filter((p) => p.mediaUrls.includes('/media-files/bob.jpg'))).toHaveLength(1);

    const alice = persons.find((p) => p.id === 'personAlice');
    expect(alice).toBeDefined();
    expect(alice.count).toBe(2);
    expect(alice.mediaUrls.sort()).toEqual(['/media-files/alice.jpg', '/media-files/bob.jpg']);
    expect(alice.sourceHandles.sort()).toEqual(['@alice', '@bob']);
    // getPersons() doesn't expose identityHandle — check via getPersonWithFaces.
    expect(faceIndexer.getPersonWithFaces('personAlice').identityHandle).toBe('@alice'); // never overwritten by the alias

    // The genuinely new file still gets its own person, unaffected.
    expect(persons).toHaveLength(2);
  });

  test('merging a handle-keyed person into a handle-less clustered person keeps them as one person after a rescan (not two under the same id)', async () => {
    fs.writeFileSync(path.join(mediaDir, 'clustered.jpg'), 'bytes-clustered');
    fs.writeFileSync(path.join(mediaDir, 'bob.jpg'), 'bytes-bob');
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'bytes-new');

    const embeddingClustered = new Array(512).fill(0.1);
    const embeddingB = new Array(512).fill(0.9);
    const embeddingNew = new Array(512).fill(0.5);

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('clustered.jpg'), hashOf('bob.jpg')],
        indexedUrls: ['/media-files/clustered.jpg', '/media-files/bob.jpg'],
        faces: [
          {
            id: 'fC',
            mediaUrl: '/media-files/clustered.jpg',
            personId: 'personTarget',
            embedding: embeddingClustered,
            qualityScore: 0.9,
          },
          {
            id: 'fB',
            mediaUrl: '/media-files/bob.jpg',
            personId: 'personBob',
            embedding: embeddingB,
            qualityScore: 0.9,
            sourceHandle: '@bob',
          },
        ],
        persons: [
          {
            id: 'personTarget',
            name: 'Dave',
            nameSource: 'custom',
            mediaUrls: ['/media-files/clustered.jpg'],
            centroid: embeddingClustered,
            faceCount: 1,
            identityHandle: null,
            sourceHandles: [],
          },
          {
            id: 'personBob',
            name: '@bob',
            nameSource: 'default',
            mediaUrls: ['/media-files/bob.jpg'],
            centroid: embeddingB,
            faceCount: 1,
            identityHandle: '@bob',
            sourceHandles: ['@bob'],
          },
        ],
      }),
    );

    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
      }),
      clusterFaces: jest.fn(async (faces) => ({
        ok: true,
        clusters: [],
        noise: faces.map((_, i) => i),
      })),
    }));

    const faceIndexer = require('../lib/faceIndexer');

    expect(faceIndexer.mergePerson('personBob', 'personTarget')).toBe(true);

    await faceIndexer.buildIndex([
      { url: '/media-files/clustered.jpg', type: 'image' },
      { url: '/media-files/bob.jpg', type: 'image', sourceHandle: '@bob' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    const persons = faceIndexer.getPersons();
    // Exactly one entry for personTarget's id — not a duplicate under the
    // same id from the handle-group loop pushing a second object.
    expect(persons.filter((p) => p.id === 'personTarget')).toHaveLength(1);

    const dave = persons.find((p) => p.id === 'personTarget');
    expect(dave.name).toBe('Dave'); // custom name preserved, not reset to "@bob"
    expect(dave.count).toBe(2);
    expect(dave.mediaUrls.sort()).toEqual(['/media-files/bob.jpg', '/media-files/clustered.jpg']);
    expect(dave.sourceHandles).toEqual(['@bob']);
    // Absorbed @bob's identity — future rebuilds must keep resolving @bob
    // back to this same person even if clustered.jpg's own face somehow
    // fails to re-match by embedding distance.
    expect(faceIndexer.getPersonWithFaces('personTarget').identityHandle).toBe('@bob');

    expect(persons).toHaveLength(2); // Dave (merged) + the new person from new.jpg
  });

  // Bug report: a manually-uploaded (Vault) face gets clustered into its own
  // handle-less person, the user merges it into the correct handle-keyed
  // person via "Keep @handle" in the duplicate-suggestions UI, and the next
  // TikTok sync's rebuild silently undoes it — the vault face pops back out
  // as a brand-new person. Root cause: a handle-less source has no
  // identityHandle for mergedHandleAliases to carry, and rebuildPersons()
  // excludes handle-keyed persons from matchExistingPerson()'s candidate
  // pool entirely, so an unpinned merged face has nothing left to re-match.
  test('merging a handle-less (Vault) person into a handle-keyed person keeps the vault face attached after a rescan', async () => {
    fs.writeFileSync(path.join(mediaDir, 'vault.jpg'), 'bytes-vault');
    fs.writeFileSync(path.join(mediaDir, 'bob.jpg'), 'bytes-bob');
    fs.writeFileSync(path.join(mediaDir, 'new.jpg'), 'bytes-new');

    const embeddingVault = new Array(512).fill(0.1);
    const embeddingB = new Array(512).fill(0.9);
    const embeddingNew = new Array(512).fill(0.5);

    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [hashOf('vault.jpg'), hashOf('bob.jpg')],
        indexedUrls: ['/media-files/vault.jpg', '/media-files/bob.jpg'],
        faces: [
          {
            id: 'fVault',
            mediaUrl: '/media-files/vault.jpg',
            personId: 'personVault',
            embedding: embeddingVault,
            qualityScore: 0.9,
          },
          {
            id: 'fB',
            mediaUrl: '/media-files/bob.jpg',
            personId: 'personBob',
            embedding: embeddingB,
            qualityScore: 0.9,
            sourceHandle: '@bob',
          },
        ],
        persons: [
          {
            id: 'personVault',
            name: 'Person 31',
            nameSource: 'default',
            mediaUrls: ['/media-files/vault.jpg'],
            centroid: embeddingVault,
            faceCount: 1,
            identityHandle: null,
            sourceHandles: [],
          },
          {
            id: 'personBob',
            name: '@bob',
            nameSource: 'default',
            mediaUrls: ['/media-files/bob.jpg'],
            centroid: embeddingB,
            faceCount: 1,
            identityHandle: '@bob',
            sourceHandles: ['@bob'],
          },
        ],
      }),
    );

    let clusterFacesCallArg = null;
    jest.doMock('../lib/faceSidecarClient', () => ({
      health: jest.fn().mockResolvedValue({ ok: true }),
      detectFaces: jest.fn().mockResolvedValue({
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
      }),
      clusterFaces: jest.fn(async (faces) => {
        clusterFacesCallArg = faces;
        return { ok: true, clusters: [], noise: faces.map((_, i) => i) };
      }),
    }));

    const faceIndexer = require('../lib/faceIndexer');

    expect(faceIndexer.mergePerson('personVault', 'personBob')).toBe(true);
    expect(faceIndexer.getPersons().find((p) => p.id === 'personVault')).toBeUndefined();

    await faceIndexer.buildIndex([
      { url: '/media-files/vault.jpg', type: 'image' },
      { url: '/media-files/bob.jpg', type: 'image', sourceHandle: '@bob' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    // fVault's pin followed it to personBob — it never reached the
    // clusterer, so it has no chance to re-match onto a fresh person.
    expect(clusterFacesCallArg.some((f) => f.id === 'fVault')).toBe(false);

    const persons = faceIndexer.getPersons();
    // The merge must not have silently undone itself — no fresh
    // "Person N" reappeared holding the vault face.
    expect(persons.filter((p) => p.mediaUrls.includes('/media-files/vault.jpg'))).toHaveLength(1);

    const bob = persons.find((p) => p.id === 'personBob');
    expect(bob).toBeDefined();
    expect(bob.count).toBe(2);
    expect(bob.mediaUrls.sort()).toEqual(['/media-files/bob.jpg', '/media-files/vault.jpg']);
    expect(faceIndexer.getPersonWithFaces('personBob').identityHandle).toBe('@bob');

    expect(persons).toHaveLength(2); // Bob (merged) + the new person from new.jpg
  });
});

describe('getDuplicatePersonSuggestions', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-dupe-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  const vec = require('./helpers/faceVector').faceVector;

  function writeIndex(persons) {
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [],
        persons,
      }),
    );
  }

  test('flags two persons whose centroids sit within the cluster epsilon', () => {
    writeIndex([
      { id: 'p1', name: 'Alice', faceCount: 3, centroid: vec(0) },
      { id: 'p2', name: '@alice_alt', faceCount: 2, centroid: vec(0.1) },
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    const { suggestions, capped } = faceIndexer.getDuplicatePersonSuggestions();

    expect(capped).toBe(false);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({
      personA: { id: 'p1', name: 'Alice', faceCount: 3 },
      personB: { id: 'p2', name: '@alice_alt', faceCount: 2 },
    });
    expect(suggestions[0].distance).toBeCloseTo(0.1, 5);
    expect(suggestions[0].confidence).toBeGreaterThan(0.9);
  });

  test('keeps a dismissed duplicate pair hidden after reload', () => {
    writeIndex([
      { id: 'p1', name: 'Alice', faceCount: 3, centroid: vec(0) },
      { id: 'p2', name: '@alice_alt', faceCount: 2, centroid: vec(0.1) },
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.dismissDuplicatePersonSuggestion('p1', 'p2')).toBe(true);

    jest.resetModules();
    const reloaded = require('../lib/faceIndexer');
    expect(reloaded.getDuplicatePersonSuggestions().suggestions).toEqual([]);
  });

  test('does not flag persons whose centroids are far apart', () => {
    writeIndex([
      { id: 'p1', name: 'Alice', faceCount: 3, centroid: vec(0) },
      { id: 'p2', name: 'Bob', faceCount: 2, centroid: vec(10) },
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    const { suggestions } = faceIndexer.getDuplicatePersonSuggestions();
    expect(suggestions).toHaveLength(0);
  });

  test('only suggests matches at or above 54% confidence', () => {
    process.env.ROLLCALL_CLUSTER_EPSILON = '0.6';
    writeIndex([
      { id: 'in1', name: 'In 1', faceCount: 2, centroid: vec(0) },
      { id: 'in2', name: 'In 2', faceCount: 2, centroid: vec(0.55) }, // 54.2%
      { id: 'out1', name: 'Out 1', faceCount: 2, centroid: vec(10) },
      { id: 'out2', name: 'Out 2', faceCount: 2, centroid: vec(10.56) }, // 53.3%
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    const { suggestions } = faceIndexer.getDuplicatePersonSuggestions();

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ personA: { id: 'in1' }, personB: { id: 'in2' } });
    expect(suggestions[0].confidence).toBeCloseTo(1 - 0.55 / 1.2, 6);
  });

  // RC-150: the average of very different faces is short, and as stored it is
  // close to everybody's. That filled the queue with false matches.
  test('does not match people only because their faces vary a lot', () => {
    // The average of 12 different looks.
    const blend = (start) => {
      const looks = Array.from({ length: 12 }, (_, i) => vec(start + 2 * i));
      return looks[0].map((_, k) => looks.reduce((sum, look) => sum + look[k], 0) / 12);
    };
    writeIndex([
      { id: 'mixed', name: 'Merged by hand', faceCount: 12, centroid: blend(0) },
      { id: 'varied', name: '@varied', faceCount: 12, centroid: blend(100) },
    ]);
    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.getDuplicatePersonSuggestions().suggestions).toEqual([]);
    expect(faceIndexer.getMergeSuggestions('mixed')).toEqual([]);
  });

  test('skips persons with no centroid (singleton clusters that never got one)', () => {
    writeIndex([
      { id: 'p1', name: 'Alice', faceCount: 3, centroid: vec(0) },
      { id: 'p2', name: '@alice_alt', faceCount: 1, centroid: null },
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    const { suggestions } = faceIndexer.getDuplicatePersonSuggestions();
    expect(suggestions).toHaveLength(0);
  });

  test('sorts by closest distance first and caps at 15', () => {
    // 17 persons, each one epsilon-close to a shared origin so every
    // consecutive pair qualifies as a suggestion — more than the 15 cap.
    const persons = Array.from({ length: 17 }, (_, i) => ({
      id: `p${i}`,
      name: `Person ${i}`,
      faceCount: 1,
      centroid: vec(i * 0.001), // tiny, monotonically increasing spread
    }));
    writeIndex(persons);

    const faceIndexer = require('../lib/faceIndexer');
    const { suggestions } = faceIndexer.getDuplicatePersonSuggestions();

    expect(suggestions.length).toBeLessThanOrEqual(15);
    for (let i = 1; i < suggestions.length; i++) {
      expect(suggestions[i].distance).toBeGreaterThanOrEqual(suggestions[i - 1].distance);
    }
  });

  // RC-168: the old limit of 500 left a library of 1,293 people with an
  // always-empty review queue.
  test('still finds the matches in a library of well over 1,000 people', () => {
    const persons = Array.from({ length: 1500 }, (_, i) => ({
      id: `p${i}`,
      name: `Person ${i}`,
      faceCount: 1,
      centroid: vec(i),
    }));
    persons.push({ id: 'twin', name: 'Twin', faceCount: 1, centroid: vec(700.1) });
    writeIndex(persons);

    const faceIndexer = require('../lib/faceIndexer');
    const { suggestions, capped } = faceIndexer.getDuplicatePersonSuggestions();
    expect(capped).toBe(false);
    expect(suggestions.map(({ personA, personB }) => [personA.id, personB.id])).toEqual([
      ['p700', 'twin'],
    ]);
  });

  // Later calls only compare the people who changed.
  test('follows people who move, appear and disappear after the first call', () => {
    const person = (id, x) => ({ id, name: id, faceCount: 1, centroid: vec(x) });
    writeIndex([person('a', 0), person('b', 0.1), person('c', 5), person('d', 9)]);
    const faceIndexer = require('../lib/faceIndexer');
    const store = require('../lib/sqliteStore');
    const pairs = () =>
      faceIndexer
        .getDuplicatePersonSuggestions()
        .suggestions.map(({ personA, personB }) => `${personA.id}-${personB.id}`)
        .sort();
    const move = (id, x) =>
      store.updateFaceIndexEntity('persons', id, (entry) => {
        entry.centroid = vec(x);
      });
    expect(pairs()).toEqual(['a-b']);

    move('c', 9.1);
    expect(pairs()).toEqual(['a-b', 'c-d']);
    move('b', 20);
    expect(pairs()).toEqual(['c-d']);
    move('b', 9.05);
    expect(pairs()).toEqual(['b-c', 'b-d', 'c-d']);
    store.removeFaceIndexEntity('persons', 'c');
    expect(pairs()).toEqual(['b-d']);
    // A new name shows without the pair being compared again.
    faceIndexer.renamePerson('d', 'Dora');
    expect(faceIndexer.getDuplicatePersonSuggestions().suggestions[0].personB.name).toBe('Dora');
  });

  test('leaves out hidden people before taking the closest 15', () => {
    // 20 lookalikes, closer to each other than the visible pair.
    const persons = Array.from({ length: 20 }, (_, i) => ({
      id: `hidden${i}`,
      name: `Hidden ${i}`,
      faceCount: 1,
      centroid: vec(i * 0.001),
    }));
    persons.push(
      { id: 'p1', name: 'Alice', faceCount: 1, centroid: vec(50) },
      { id: 'p2', name: 'Alice again', faceCount: 1, centroid: vec(50.2) },
    );
    writeIndex(persons);

    const faceIndexer = require('../lib/faceIndexer');
    const hidden = new Set(persons.slice(0, 20).map(({ id }) => id));
    const { suggestions } = faceIndexer.getDuplicatePersonSuggestions({ hidden });
    expect(suggestions.map(({ personA, personB }) => [personA.id, personB.id])).toEqual([
      ['p1', 'p2'],
    ]);
  });

  // One person against the rest stays cheap, so getMergeSuggestions() has no
  // limit. The people are handed over directly: storing 5,000 takes seconds.
  test('past 5,000 people it reports capped:true, and only merge suggestions still work', () => {
    const persons = Array.from({ length: 5001 }, (_, i) => ({
      id: `p${i}`,
      name: `Person ${i}`,
      faceCount: 1,
      centroid: vec(i),
    }));
    persons[5000].centroid = vec(0.05);
    writeIndex(persons.slice(0, 2));
    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.getPersons(); // imports the file
    const store = require('../lib/sqliteStore');
    const stored = store.readFaceIndex(['persons']);
    jest.spyOn(store, 'readFaceIndex').mockReturnValue({ ...stored, persons });

    const { suggestions, capped } = faceIndexer.getDuplicatePersonSuggestions();
    expect(capped).toBe(true);
    expect(suggestions).toHaveLength(0);
    expect(faceIndexer.getMergeSuggestions('p0').map(({ id }) => id)).toEqual(['p5000']);
  });
});

describe('getMixedGroups', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-mixed-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  const vec = require('./helpers/faceVector').faceVector;
  // `count` faces of whoever `who` is, named after the person they are filed under.
  const facesOf = (prefix, who, count, qualityScore = 0.9) =>
    Array.from({ length: count }, (_, i) => [`${prefix}${i}`, who + i / 1000, qualityScore]);

  // Faces as [id, vector, quality, file]; each is in its own file by default.
  function writePeople(people) {
    const faces = Object.entries(people).flatMap(([personId, list]) =>
      list.map(([id, x, qualityScore = 0.9, file = id]) => ({
        id,
        personId,
        qualityScore,
        mediaUrl: `/media-files/${file}.jpg`,
        cropUrl: `/api/media/face/${id}.jpg`,
        embedding: x.length ? x : vec(x),
      })),
    );
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces,
        persons: Object.entries(people).map(([id, list]) => ({
          id,
          name: id,
          nameSource: 'custom',
          centroid: vec(0),
          faceCount: list.length,
          mediaUrls: [
            ...new Set(list.map(([face, , , file = face]) => `/media-files/${file}.jpg`)),
          ],
        })),
      }),
    );
    const indexer = require('../lib/faceIndexer');
    return {
      ...indexer,
      mixed: (options) => indexer.getMixedGroups(indexer.getPersons(), options),
    };
  }
  const ids = (groups) => groups.map(({ personId }) => personId);

  test('leaves out groups whose faces all look alike, and people with one face', async () => {
    const { mixed } = writePeople({ same: facesOf('s', 50, 12), one: [['o', 70]], none: [] });

    expect(await mixed()).toEqual([]);
  });

  test('shows the main group and an example of every other look', async () => {
    const { mixed } = writePeople({
      mix: [
        ...facesOf('stranger', 90, 1, 0.5),
        ...facesOf('friend', 70, 3),
        ...facesOf('owner', 50, 6),
      ],
    });

    const [group, ...rest] = await mixed();

    expect(rest).toEqual([]);
    expect(group).toMatchObject({
      personId: 'mix',
      faces: 10,
      compared: 10,
      outside: 4,
      unclear: 1,
      main: { count: 6 },
    });
    expect(group.main.examples.map(({ id }) => id)).toEqual(['owner0', 'owner1', 'owner2']);
    expect(group.others).toEqual([
      { count: 3, example: { id: 'friend0', cropUrl: '/api/media/face/friend0.jpg' } },
      { count: 1, example: { id: 'stranger0', cropUrl: '/api/media/face/stranger0.jpg' } },
    ]);
  });

  test('faces that change step by step are one look', async () => {
    const turned = (angle) => {
      const face = new Array(512).fill(0);
      face[0] = Math.cos(angle);
      face[1] = Math.sin(angle);
      return face;
    };
    // The first and the last are 1.4 apart, more than two people often are.
    const faces = [0, 0.4, 0.8, 1.2, 1.6].map((angle, i) => [`f${i}`, turned(angle)]);
    const { mixed } = writePeople({ range: faces });

    expect(await mixed()).toEqual([]);
  });

  test('ranks by how sure the difference is, so a tiny group does not outrank a big one', async () => {
    const { mixed } = writePeople({
      pair: [...facesOf('p', 50, 1), ...facesOf('q', 60, 1)],
      few: [...facesOf('f', 50, 2), ...facesOf('g', 60, 1), ...facesOf('h', 70, 1)],
      many: [...facesOf('m', 50, 20), ...facesOf('n', 60, 20)],
      mostly: [...facesOf('x', 50, 38), ...facesOf('y', 60, 2)],
    });

    // Half of 4 is weaker evidence than half of 40. Two faces, or 2 strays
    // among 40, are not enough to call a group mixed.
    expect(ids(await mixed())).toEqual(['many', 'few']);
  });

  test('takes main examples from different files', async () => {
    const { mixed } = writePeople({
      mix: [
        ['v1', 50, 0.95, 'video'],
        ['v2', 50.01, 0.94, 'video'],
        ['photo', 50.02, 0.93],
        ...facesOf('other', 80, 3),
      ],
    });

    const [{ main }] = await mixed();

    expect(main.count).toBe(3);
    expect(main.examples.map(({ id }) => id)).toEqual(['v1', 'photo']);
  });

  test('compares only the clearest faces of someone with very many', async () => {
    const { mixed } = writePeople({
      crowd: [...facesOf('c', 50, 100), ...facesOf('d', 60, 60), ...facesOf('blurry', 70, 20, 0.2)],
    });

    expect((await mixed())[0]).toMatchObject({
      faces: 180,
      compared: 150,
      outside: 50,
      unclear: 0,
    });
  });

  test('does not use faces from hidden files, also after they were compared', async () => {
    const { mixed } = writePeople({
      mix: [...facesOf('open', 50, 5), ...facesOf('secret', 60, 5)],
    });
    const hiddenFile = (url) => url.includes('secret');

    expect(ids(await mixed())).toEqual(['mix']);
    expect(await mixed({ hiddenFile })).toEqual([]);
    expect(ids(await mixed())).toEqual(['mix']);
  });

  test('notices a rejected face, a moved face and a merge', async () => {
    const { mixed, rejectFace, reassignFace, mergePerson } = writePeople({
      ann: [...facesOf('a', 50, 3), ...facesOf('b', 60, 2)],
      bob: facesOf('c', 70, 3),
    });
    const outside = async () =>
      Object.fromEntries((await mixed()).map((group) => [group.personId, group.outside]));
    expect(await outside()).toEqual({ ann: 2 });

    expect(rejectFace('b1')).toBe(true);
    expect(await outside()).toEqual({});

    expect(reassignFace('b0', 'bob')).toBeTruthy();
    expect(reassignFace('a2', 'bob')).toBeTruthy();
    expect(await outside()).toEqual({ bob: 2 });

    expect(mergePerson('ann', 'bob')).toBeTruthy();
    expect(await outside()).toEqual({ bob: 4 });
  });

  test('answers two requests at once, and does not stay broken after a failure', async () => {
    const { mixed } = writePeople({ mix: [...facesOf('a', 50, 5), ...facesOf('b', 60, 5)] });
    const store = require('../lib/sqliteStore');
    const read = store.listFaceIdsByPerson;
    store.listFaceIdsByPerson = () => {
      throw new Error('disk');
    };
    await expect(mixed()).rejects.toThrow('disk');
    store.listFaceIdsByPerson = read;

    const [first, second] = await Promise.all([mixed(), mixed()]);
    expect(ids(first)).toEqual(['mix']);
    expect(second).toEqual(first);
  });
});

describe('getMatchEvidence', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-evidence-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  const vec = require('./helpers/faceVector').faceVector;

  // Faces as [id, vector, quality, file]; each is in its own file by default.
  function writePeople(people) {
    const faces = Object.entries(people).flatMap(([personId, list]) =>
      list.map(([id, x, qualityScore = 0.8, file = id]) => ({
        id,
        personId,
        qualityScore,
        mediaUrl: `/media-files/${file}.jpg`,
        cropUrl: id === 'no_crop' ? null : `/api/media/face/${id}.jpg`,
        embedding: vec(x),
      })),
    );
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces,
        persons: Object.keys(people).map((id) => ({ id, name: id, centroid: vec(0) })),
      }),
    );
    return require('../lib/faceIndexer');
  }
  const pairIds = ({ alike }) => alike.map(({ a, b }) => `${a.id}:${b.id}`);

  test('pairs the most alike faces, each face once, and counts the faces that match', () => {
    const { getMatchEvidence } = writePeople({
      a: [
        ['a1', 5],
        ['a2', 5.3],
        ['a3', 9],
      ],
      b: [
        ['b1', 5.05],
        ['b2', 5.6],
      ],
    });

    const evidence = getMatchEvidence('a', 'b');

    // a1 is also near b2, but both of them already have a closer partner.
    expect(pairIds(evidence)).toEqual(['a1:b1', 'a2:b2']);
    expect(evidence.alike[0].a).toEqual({ id: 'a1', cropUrl: '/api/media/face/a1.jpg' });
    expect(evidence.a).toEqual({
      matching: 2,
      compared: 3,
      unlike: [{ id: 'a3', cropUrl: '/api/media/face/a3.jpg' }],
    });
    expect(evidence.b).toEqual({ matching: 2, compared: 2, unlike: [] });
  });

  test('shows the clearest faces of each person when none are alike', () => {
    const { getMatchEvidence } = writePeople({
      a: [
        ['blurry', 1, 0.2],
        ['clear', 2, 0.9],
        ['fair', 3, 0.5],
        ['good', 4, 0.7],
      ],
      b: [['only', 20]],
    });

    const evidence = getMatchEvidence('a', 'b');

    expect(evidence.alike).toEqual([]);
    expect(evidence.a.matching).toBe(0);
    expect(evidence.a.unlike.map(({ id }) => id)).toEqual(['clear', 'good', 'fair']);
    expect(evidence.b).toMatchObject({ matching: 0, compared: 1, unlike: [{ id: 'only' }] });
  });

  test('takes one face from each file, so frames of one video are not three examples', () => {
    const { getMatchEvidence } = writePeople({
      a: [
        ['a1', 5, 0.8, 'video'],
        ['a2', 5.01, 0.8, 'video'],
        ['a3', 5.2, 0.8, 'photo'],
        ['a4', 8, 0.8, 'other'],
        ['a5', 8.1, 0.8, 'other'],
      ],
      b: [
        ['b1', 5],
        ['b2', 5.01],
        ['b3', 5.02],
      ],
    });

    const evidence = getMatchEvidence('a', 'b');

    expect(evidence.alike.map(({ a }) => a.id)).toEqual(['a1', 'a3']);
    expect(evidence.a.unlike).toHaveLength(1);
  });

  test('leaves out faces from hidden files and faces without a crop', () => {
    const { getMatchEvidence } = writePeople({
      a: [
        ['secret', 5],
        ['no_crop', 5],
        ['open', 5.4],
      ],
      b: [['b1', 5]],
    });

    const hiddenFile = (url) => url === '/media-files/secret.jpg';
    const evidence = getMatchEvidence('a', 'b', { hiddenFile });

    expect(pairIds(evidence)).toEqual(['open:b1']);
    expect(evidence.a.compared).toBe(1);
    expect(JSON.stringify(evidence)).not.toContain('secret');
  });

  test('compares only the clearest faces of someone with very many', () => {
    const { getMatchEvidence } = writePeople({
      a: Array.from({ length: 160 }, (_, i) => [`a${i}`, 5, i < 10 ? 0.1 : 0.9]),
      b: [['b1', 5]],
    });

    expect(getMatchEvidence('a', 'b').a).toMatchObject({ matching: 150, compared: 150 });
  });

  test('has nothing to show for a person without faces', () => {
    const { getMatchEvidence } = writePeople({ a: [], b: [['b1', 5]] });

    expect(getMatchEvidence('a', 'b')).toEqual({
      alike: [],
      a: { matching: 0, compared: 0, unlike: [] },
      b: { matching: 0, compared: 1, unlike: [] },
    });
  });
});

describe('getMergeSuggestions', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let dataDir;
  let origEnv;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-merge-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.ROLLCALL_CLUSTER_EPSILON = '1.05';
    jest.resetModules();
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  const vec = require('./helpers/faceVector').faceVector;

  function writeIndex(persons) {
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        indexed: [],
        indexedUrls: [],
        faces: [],
        persons,
      }),
    );
  }

  test("returns one person's closest look-alikes, closest first, without the person", () => {
    writeIndex([
      { id: 'p1', name: 'Alice', faceCount: 3, faceUrl: '/a.jpg', centroid: vec(0) },
      { id: 'p2', name: '@alice_far', faceCount: 2, faceUrl: '/b.jpg', centroid: vec(0.3) },
      { id: 'p3', name: '@alice_near', faceCount: 4, faceUrl: '/c.jpg', centroid: vec(0.1) },
      // Under 54% confidence, like the duplicate queue.
      { id: 'p4', name: 'Weak', faceCount: 1, centroid: vec(1) },
      { id: 'p5', name: 'No centroid', faceCount: 1, centroid: null },
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    const suggestions = faceIndexer.getMergeSuggestions('p1');

    expect(suggestions.map(({ id }) => id)).toEqual(['p3', 'p2']);
    expect(suggestions[0]).toMatchObject({
      id: 'p3',
      name: '@alice_near',
      faceUrl: '/c.jpg',
      faceCount: 4,
    });
    expect(suggestions[0].confidence).toBeCloseTo(1 - 0.1 / 2.1, 5);
  });

  test('leaves out pairs dismissed as not the same person', () => {
    writeIndex([
      { id: 'p1', name: 'Alice', faceCount: 3, centroid: vec(0) },
      { id: 'p2', name: '@alice_alt', faceCount: 2, centroid: vec(0.1) },
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    faceIndexer.dismissDuplicatePersonSuggestion('p2', 'p1');
    expect(faceIndexer.getMergeSuggestions('p1')).toEqual([]);
  });

  test('caps the result at the requested limit', () => {
    writeIndex([
      { id: 'p0', name: 'Origin', faceCount: 1, centroid: vec(0) },
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `p${i + 1}`,
        name: `Person ${i + 1}`,
        faceCount: 1,
        centroid: vec((i + 1) * 0.01),
      })),
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.getMergeSuggestions('p0').map(({ id }) => id)).toEqual([
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
    ]);
    expect(faceIndexer.getMergeSuggestions('p0', { limit: 2 })).toHaveLength(2);
  });

  test('returns nothing for an unknown person or one with no centroid', () => {
    writeIndex([
      { id: 'p1', name: 'Alice', faceCount: 1, centroid: null },
      { id: 'p2', name: 'Bob', faceCount: 1, centroid: vec(0) },
    ]);

    const faceIndexer = require('../lib/faceIndexer');
    expect(faceIndexer.getMergeSuggestions('missing')).toEqual([]);
    expect(faceIndexer.getMergeSuggestions('p1')).toEqual([]);
  });
});

// RC-149: clustering says who someone is only for faces without a handle, so
// a rebuild compares those, plus the accounts whose cover has to be picked
// again. Everything used to be compared with everything on each new file.
describe('rebuildPersons clusters only the faces that need it', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let dataDir;
  let origEnv;
  let clusterFaces;
  let rebuildPersons;

  beforeEach(() => {
    origEnv = { ...process.env };
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-fi-cluster-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.ROLLCALL_CLUSTER_EPSILON = '1';
    jest.resetModules();
    // Groups faces within 0.5 of the group's first.
    clusterFaces = jest.fn(async (faces) => {
      const groups = [];
      faces.forEach((face, idx) => {
        const near = (group) => distance(faces[group[0]].embedding, face.embedding) <= 0.5;
        const group = groups.find(near);
        if (group) group.push(idx);
        else groups.push([idx]);
      });
      groups.sort((a, b) => b.length - a.length);
      return {
        ok: true,
        clusters: groups
          .filter((group) => group.length > 1)
          .map((memberIdxs) => ({
            memberIdxs,
            faceCount: memberIdxs.length,
            centroid: average(memberIdxs.map((i) => faces[i].embedding)),
          })),
        noise: groups.filter((group) => group.length === 1).flat(),
      };
    });
    jest.doMock('../lib/faceSidecarClient', () => ({ clusterFaces }));
    const faceIndexer = require('../lib/faceIndexer');
    rebuildPersons = faceIndexer._private.rebuildPersons;
    fs.mkdirSync(faceIndexer.FACES_DIR, { recursive: true });
    cropOf = (name) => path.join(faceIndexer.FACES_DIR, name);
  });
  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
    jest.resetModules();
  });

  let cropOf;
  const vec = require('./helpers/faceVector').faceVector;
  const distance = (a, b) => Math.hypot(...a.map((value, i) => value - b[i]));
  const average = (vectors) =>
    vectors[0].map((_, i) => vectors.reduce((sum, vector) => sum + vector[i], 0) / vectors.length);
  function face(id, x, extra = {}) {
    fs.writeFileSync(cropOf(`${id}.jpg`), id);
    return {
      id,
      embedding: vec(x),
      mediaUrl: `/media-files/${id}.jpg`,
      cropUrl: `/api/media/face/${id}.jpg`,
      qualityScore: 0.5,
      personId: null,
      pinnedPersonId: null,
      ...extra,
    };
  }
  async function rebuild(faces, persons = []) {
    const index = { faces: faces.map((item) => ({ ...item })), persons: [...persons] };
    clusterFaces.mockClear();
    expect(await rebuildPersons(index, { persons })).toMatchObject({ ok: true });
    return index;
  }
  const sent = () => clusterFaces.mock.calls.map(([faces]) => faces.map(({ id }) => id));
  const cover = (person) => fs.readFileSync(cropOf(`${person.id}.jpg`), 'utf8');

  test('accounts are clustered once, then only when their faces change', async () => {
    const faces = [
      face('a1', 1, { sourceHandle: '@a' }),
      face('a2', 1.1, { sourceHandle: '@a' }),
      face('b1', 5, { sourceHandle: '@b' }),
      face('x1', 9),
    ];
    const first = await rebuild(faces);
    expect(sent()).toEqual([['x1'], ['a1', 'a2', 'b1']]);

    const second = await rebuild(first.faces, first.persons);
    expect(sent()).toEqual([['x1']]);
    expect(second.persons).toEqual(first.persons);

    const third = await rebuild(
      [...second.faces, face('b2', 5.1, { sourceHandle: '@b' })],
      second.persons,
    );
    expect(sent()).toEqual([['x1'], ['b1', 'b2']]);
    expect(third.persons.find((person) => person.identityHandle === '@b').faceCount).toBe(2);
  });

  test('an account keeps the cover of its most common face', async () => {
    // One great picture of a bystander must not beat the owner's own face.
    const { faces, persons } = await rebuild([
      face('owner1', 1, { sourceHandle: '@a' }),
      face('owner2', 1.1, { sourceHandle: '@a', qualityScore: 0.6 }),
      face('bystander', 7, { sourceHandle: '@a', qualityScore: 0.99 }),
    ]);
    expect(cover(persons[0])).toBe('owner2');
    const again = await rebuild(faces, persons);
    expect(cover(again.persons[0])).toBe('owner2');
    expect(clusterFaces).not.toHaveBeenCalled();
  });

  test('a missing cover, a new account and a removed face are clustered again', async () => {
    const { faces, persons } = await rebuild([
      face('a1', 1, { sourceHandle: '@a' }),
      face('a2', 1.1, { sourceHandle: '@a' }),
      face('a3', 1.2, { sourceHandle: '@a' }),
    ]);
    await rebuild(faces.slice(1), persons);
    expect(sent()).toEqual([['a2', 'a3']]);
    fs.rmSync(cropOf(`${persons[0].id}.jpg`));
    const healed = await rebuild(faces, persons);
    expect(sent()).toEqual([['a1', 'a2', 'a3']]);
    expect(fs.existsSync(cropOf(`${healed.persons[0].id}.jpg`))).toBe(true);
  });

  test('faces of an account never join faces without a handle into one person', async () => {
    const { persons } = await rebuild([
      face('x1', 1),
      face('link', 1.3, { sourceHandle: '@a' }),
      face('x2', 1.6),
    ]);
    expect(persons.map(({ mediaUrls }) => mediaUrls.length)).toEqual([1, 1, 1]);
  });

  const personRecord = (id, x, extra = {}) => ({
    id,
    name: id,
    nameSource: 'custom',
    centroid: vec(x),
    faceCount: 1,
    mediaUrls: [],
    faceUrl: `/api/media/face/${id}.jpg`,
    ...extra,
  });

  test('faces stay with their person when another is nearer', async () => {
    const { faces } = await rebuild(
      [face('m1', 2, { personId: 'mine' }), face('m2', 2.1, { personId: 'mine' })],
      [personRecord('nearer', 2.05), personRecord('mine', 2.6)],
    );
    expect(faces.map(({ personId }) => personId)).toEqual(['mine', 'mine']);
  });

  test('a part that splits off becomes someone new, not the next nearest person', async () => {
    const { faces, persons } = await rebuild(
      [
        ...['p1', 'p2', 'p3'].map((id, i) => face(id, 2 + i / 100, { personId: 'mine' })),
        face('q1', 2.55, { personId: 'mine' }),
        face('q2', 2.56, { personId: 'mine' }),
      ],
      [personRecord('mine', 2.3), personRecord('nearer', 2.65)],
    );
    expect(faces.slice(0, 3).map(({ personId }) => personId)).toEqual(['mine', 'mine', 'mine']);
    const split = persons.find(({ id }) => id === faces[3].personId);
    expect(faces[4].personId).toBe(split.id);
    expect(['mine', 'nearer']).not.toContain(split.id);
    expect(split.name).toMatch(/^Person \d+$/);
  });

  test('new faces still go to the nearest person', async () => {
    const { faces } = await rebuild(
      [face('n1', 2), face('n2', 2.1)],
      [personRecord('far', 2.65), personRecord('near', 2.2)],
    );
    expect(faces.map(({ personId }) => personId)).toEqual(['near', 'near']);
  });

  // RC-150: as stored, the average of very different faces is within the
  // epsilon of any stranger.
  test('a stranger does not join someone whose faces look nothing alike', async () => {
    const looks = Array.from({ length: 30 }, (_, i) => vec(2 * i));
    const { faces } = await rebuild(
      [face('n1', 200), face('n2', 200.49)],
      [{ ...personRecord('mixed', 0), centroid: average(looks), faceCount: 30 }],
    );
    expect(faces[0].personId).toBe(faces[1].personId);
    expect(faces[0].personId).not.toBe('mixed');
  });
});
