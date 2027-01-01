import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import fs from 'node:fs';
import { setImmediate } from 'node:timers';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { execFileSync, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const originalDataDir = process.env.ROLLCALL_DATA_DIR;
const originalMediaDir = process.env.ROLLCALL_MEDIA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-bun-mock-indexer-'));
process.env.ROLLCALL_DATA_DIR = dataDir;
process.env.ROLLCALL_MEDIA_DIR = dataDir;

const sidecar = {
  health: mock(async () => ({ ok: true })),
  detectFaces: mock(async () => ({
    ok: true,
    faces: [{ x: 20, y: 20, w: 80, h: 80, score: 0.9, embedding: new Array(512).fill(0.1) }],
  })),
  clusterFaces: mock(async (_faces) => ({ ok: true, clusters: [], noise: [0] })),
};

mock.module('../lib/faceSidecarClient.js', () => sidecar);
mock.module('../lib/logger.js', () => ({
  custom: mock(),
  error: mock(),
  warn: mock(),
  info: mock(),
}));
const indexer = require('../lib/faceIndexer');

afterAll(() => {
  require('../lib/sqliteStore').close();
  if (originalDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
  else process.env.ROLLCALL_DATA_DIR = originalDataDir;
  if (originalMediaDir === undefined) delete process.env.ROLLCALL_MEDIA_DIR;
  else process.env.ROLLCALL_MEDIA_DIR = originalMediaDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const method of ['health', 'detectFaces', 'clusterFaces']) {
    sidecar[method].mockClear();
  }
  sidecar.health.mockImplementation(async () => ({ ok: true }));
  sidecar.detectFaces.mockImplementation(async () => ({
    ok: true,
    faces: [{ x: 20, y: 20, w: 80, h: 80, score: 0.9, embedding: new Array(512).fill(0.1) }],
  }));
  sidecar.clusterFaces.mockImplementation(async () => ({ ok: true, clusters: [], noise: [0] }));
  require('../lib/sqliteStore').remove('face-index');
  fs.rmSync(path.join(dataDir, 'rollcall-index.json'), { force: true });
  fs.rmSync(path.join(dataDir, '.rollcall'), { recursive: true, force: true });
  for (const file of [
    'photo.jpg',
    'corrupt.jpg',
    'slow.jpg',
    'a.jpg',
    'b.jpg',
    'c.jpg',
    'doomed.jpg',
    'vanishing.jpg',
    'kept.jpg',
    'gone.jpg',
    'alice.jpg',
    'bob.jpg',
    'clustered.jpg',
    'new.jpg',
  ]) {
    fs.rmSync(path.join(dataDir, file), { force: true });
  }
});

function seedRaceIndex(index) {
  require('../lib/sqliteStore').remove('face-index');
  fs.writeFileSync(path.join(dataDir, 'rollcall-index.json'), JSON.stringify(index));
  delete require.cache[require.resolve('../lib/faceIndexer')];
  return require('../lib/faceIndexer');
}

function raceFixture(filename) {
  return {
    version: 2,
    model: 'buffalo_l',
    dim: 512,
    indexed: [createHash('sha1').update(filename).digest('hex')],
    indexedUrls: [`/media-files/${filename}`],
    faces: [
      {
        id: 'faceA',
        mediaUrl: `/media-files/${filename}`,
        x: 0,
        y: 0,
        w: 10,
        h: 10,
        score: 0.9,
        qualityScore: 0.9,
        embedding: new Array(512).fill(0.1),
        personId: 'personA',
      },
    ],
    persons: [
      {
        id: 'personA',
        name: 'Person 1',
        nameSource: 'default',
        mediaUrls: [`/media-files/${filename}`],
        centroid: new Array(512).fill(0.1),
        faceCount: 1,
      },
    ],
  };
}

function useOneClusterPerFace() {
  sidecar.clusterFaces.mockImplementation(async (faces) => ({
    ok: true,
    clusters: faces.map((_face, i) => ({ memberIdxs: [i], faceCount: 1, centroid: null })),
    noise: [],
  }));
}

describe('face crops of photos with an EXIF rotation tag (RC-176)', () => {
  const WIDTH = 200;
  const HEIGHT = 120;
  // Where the sidecar finds the face: it turns a picture upright before looking.
  const FACE = { x: 120, y: 40, w: 40, h: 40 };
  // 40% padding, shifted up four pixels for headroom (face center at 55%).
  const REGION = { left: 104, top: 20, width: 72, height: 72 };
  // The upright position of a stored pixel, for each tag value in the EXIF standard.
  const UPRIGHT = {
    1: (x, y) => [x, y],
    2: (x, y) => [WIDTH - 1 - x, y],
    3: (x, y) => [WIDTH - 1 - x, HEIGHT - 1 - y],
    4: (x, y) => [x, HEIGHT - 1 - y],
    5: (x, y) => [y, x],
    6: (x, y) => [WIDTH - 1 - y, x],
    7: (x, y) => [WIDTH - 1 - y, HEIGHT - 1 - x],
    8: (x, y) => [y, HEIGHT - 1 - x],
  };

  const COLOURS = {
    grey: [128, 128, 128],
    red: [255, 0, 0],
    green: [0, 255, 0],
    blue: [0, 0, 255],
    yellow: [255, 255, 0],
  };

  // Grey, with a face of four colours, so that a turned or mirrored crop shows.
  function colourAt(x, y) {
    const right = x - FACE.x;
    const down = y - FACE.y;
    if (right < 0 || down < 0 || right >= FACE.w || down >= FACE.h) return COLOURS.grey;
    if (down < FACE.h / 2) return right < FACE.w / 2 ? COLOURS.red : COLOURS.green;
    return right < FACE.w / 2 ? COLOURS.blue : COLOURS.yellow;
  }

  // Written by hand, because sharp refuses to write the invalid value 0.
  function addTag(jpeg, orientation) {
    const exif = Buffer.from(
      `ffe100224578696600004d4d002a0000000800010112000300000001000${orientation}000000000000`,
      'hex',
    );
    return Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
  }

  async function makePhoto(orientation) {
    const toUpright = UPRIGHT[orientation || 1];
    const isSideways = orientation >= 5;
    const width = isSideways ? HEIGHT : WIDTH;
    const height = isSideways ? WIDTH : HEIGHT;
    const pixels = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) pixels.set(colourAt(...toUpright(x, y)), (y * width + x) * 3);
    const jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
      .toBuffer();
    return orientation === null ? jpeg : addTag(jpeg, orientation);
  }

  async function cropFaceOf(photo) {
    fs.writeFileSync(path.join(dataDir, 'photo.jpg'), photo);
    sidecar.detectFaces.mockImplementation(async () => ({
      ok: true,
      faces: [{ ...FACE, score: 0.9, embedding: new Array(512).fill(0.1) }],
    }));
    await indexer.buildIndex([{ url: '/media-files/photo.jpg', type: 'image' }]);
    const [face] = require('../lib/sqliteStore').readFaceIndex(['faces']).faces;
    expect(face).toMatchObject(FACE);
    return fs.readFileSync(path.join(dataDir, '.rollcall', path.basename(face.cropUrl)));
  }

  for (const orientation of [null, 0, 1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`cuts out the face upright with ${orientation === null ? 'no tag' : `tag ${orientation}`}`, async () => {
      const photo = await makePhoto(orientation);
      // sharp reports the invalid value 0 as 1, which is upright.
      const reported = orientation === null ? undefined : orientation || 1;
      expect((await sharp(photo).metadata()).orientation).toBe(reported);

      const { data, info } = await sharp(await cropFaceOf(photo))
        .raw()
        .toBuffer({ resolveWithObject: true });

      expect([info.width, info.height]).toEqual([320, 320]);
      for (const [x, y, colour] of [
        [20, 20, 'grey'],
        [116, 116, 'red'],
        [204, 116, 'green'],
        [116, 204, 'blue'],
        [204, 204, 'yellow'],
      ]) {
        const at = (y * info.width + x) * info.channels;
        // Rounded to none, half or full, since a JPEG is never exact.
        const pixel = [...data.subarray(at, at + 3)].map((value) => Math.round(value / 127.5));
        expect({ x, y, pixel }).toEqual({
          x,
          y,
          pixel: COLOURS[colour].map((v) => Math.round(v / 127.5)),
        });
      }
    });
  }

  for (const orientation of [null, 0, 1]) {
    it(`does not change a single byte of a crop with ${orientation === null ? 'no tag' : `tag ${orientation}`}`, async () => {
      const photo = await makePhoto(orientation);
      const unturned = await sharp(photo)
        .extract(REGION)
        .resize(320, 320, { fit: 'cover' })
        .jpeg({ quality: 85 })
        .toBuffer();
      expect((await cropFaceOf(photo)).equals(unturned)).toBe(true);
    });
  }
});

describe('faceIndexer CommonJS module mocks under bun:test', () => {
  it('uses a module mock for sidecar calls while indexing a real image', async () => {
    const photo = await sharp({
      create: { width: 160, height: 160, channels: 3, background: '#808080' },
    })
      .jpeg()
      .toBuffer();
    fs.writeFileSync(path.join(dataDir, 'photo.jpg'), photo);
    indexer.toggleFavorite('/media-files/photo.jpg');

    const result = await indexer.buildIndex([{ url: '/media-files/photo.jpg', type: 'image' }]);

    expect(result).toMatchObject({ ok: true, indexed: 1, retryable: false });
    expect(sidecar.health).toHaveBeenCalledTimes(1);
    expect(sidecar.detectFaces).toHaveBeenCalledTimes(1);
    expect(sidecar.clusterFaces).toHaveBeenCalledTimes(1);
    expect(indexer.getPersons()).toHaveLength(1);
    expect(indexer.getPersons()[0].mediaUrls).toEqual(['/media-files/photo.jpg']);
    expect(indexer.getFavorites()).toEqual(['/media-files/photo.jpg']);
    expect(require('../lib/sqliteStore').read('face-index').favorites).toEqual([
      '/media-files/photo.jpg',
    ]);
  });

  it('treats a permanently rejected file as a successful non-retryable run', async () => {
    sidecar.detectFaces.mockImplementation(async () => ({
      ok: false,
      error: 'image_decode_failed',
      status: 400,
    }));
    fs.writeFileSync(path.join(dataDir, 'corrupt.jpg'), 'fixture bytes');

    const result = await indexer.buildIndex([{ url: '/media-files/corrupt.jpg', type: 'image' }]);

    expect(result).toMatchObject({
      ok: true,
      retryable: false,
      skipped: [
        { url: '/media-files/corrupt.jpg', reason: 'image_decode_failed', transient: false },
      ],
    });
    expect(sidecar.detectFaces).toHaveBeenCalledTimes(1);
  });

  it('marks a transient detection failure as retryable', async () => {
    sidecar.detectFaces.mockImplementation(async () => ({ ok: false, error: 'timeout' }));
    fs.writeFileSync(path.join(dataDir, 'slow.jpg'), 'fixture bytes');

    const result = await indexer.buildIndex([{ url: '/media-files/slow.jpg', type: 'image' }]);

    expect(result).toMatchObject({ ok: true, retryable: true });
  });

  it('reports an unreachable sidecar as a fatal retryable failure', async () => {
    sidecar.health.mockImplementation(async () => ({ ok: false, error: 'ECONNREFUSED' }));

    const result = await indexer.buildIndex([]);

    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(result.error).toMatch(/Sidecar unreachable/);
    expect(sidecar.detectFaces).not.toHaveBeenCalled();
  });

  it('reports a concurrent build as busy until the first health check finishes', async () => {
    let releaseHealth;
    sidecar.health.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseHealth = () => resolve({ ok: true });
        }),
    );
    const first = indexer.buildIndex([]);
    await Promise.resolve();

    try {
      expect(await indexer.buildIndex([])).toEqual({ ok: false, busy: true });
    } finally {
      releaseHealth();
      await first;
    }
  });

  it('retries transient detection failures but does not retry permanent rejections', async () => {
    fs.writeFileSync(path.join(dataDir, 'transient.jpg'), 'fixture bytes');
    fs.writeFileSync(path.join(dataDir, 'permanent.jpg'), 'fixture bytes');
    const files = [
      { url: '/media-files/transient.jpg', type: 'image' },
      { url: '/media-files/permanent.jpg', type: 'image' },
    ];
    sidecar.detectFaces.mockImplementation(async (absPath) => {
      if (absPath.endsWith('transient.jpg')) return { ok: false, error: 'timeout' };
      return { ok: false, error: 'image_decode_failed', status: 400 };
    });

    await indexer.buildIndex(files);
    expect(indexer.getFaceCoverage().indexed).toEqual(['/media-files/permanent.jpg']);

    sidecar.detectFaces.mockImplementation(async () => ({ ok: true, faces: [] }));
    await indexer.buildIndex(files);

    expect(sidecar.detectFaces).toHaveBeenCalledTimes(3);
    expect(sidecar.detectFaces.mock.calls[2][0].endsWith('transient.jpg')).toBe(true);
    expect(indexer.getFaceCoverage().indexed.sort()).toEqual([
      '/media-files/permanent.jpg',
      '/media-files/transient.jpg',
    ]);
  });

  it('leaves a missing file eligible, then indexes it once it appears', async () => {
    const files = [{ url: '/media-files/missing.jpg', type: 'image' }];

    const missing = await indexer.buildIndex(files);
    expect(sidecar.detectFaces).not.toHaveBeenCalled();
    expect(missing.retryable).toBe(true);
    expect(indexer.getFaceCoverage().indexed).toEqual([]);

    fs.writeFileSync(path.join(dataDir, 'missing.jpg'), 'fixture bytes');
    await indexer.buildIndex(files);

    expect(sidecar.detectFaces).toHaveBeenCalledTimes(1);
    expect(indexer.getFaceCoverage().indexed).toEqual(['/media-files/missing.jpg']);
  });

  it('backfills a legacy indexed URL without reprocessing its file', async () => {
    const filename = 'already-indexed.jpg';
    fs.writeFileSync(path.join(dataDir, filename), 'fixture bytes');
    const hash = createHash('sha1').update(filename).digest('hex');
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

    await indexer.buildIndex([{ url: `/media-files/${filename}`, type: 'image' }]);

    expect(sidecar.detectFaces).not.toHaveBeenCalled();
    expect(indexer.getFaceCoverage().indexed).toEqual([`/media-files/${filename}`]);
    expect(require('../lib/sqliteStore').read('face-index').indexedUrls).toEqual([
      `/media-files/${filename}`,
    ]);
  });

  it('preserves a rename and duplicate dismissal made while indexing', async () => {
    fs.writeFileSync(path.join(dataDir, 'a.jpg'), 'bytes-a');
    fs.writeFileSync(path.join(dataDir, 'b.jpg'), 'bytes-b');
    const localIndexer = seedRaceIndex(raceFixture('a.jpg'));
    useOneClusterPerFace();
    sidecar.detectFaces.mockImplementation(async () => {
      localIndexer.renamePerson('personA', 'Alice');
      localIndexer.dismissDuplicatePersonSuggestion('personA', 'personB');
      return {
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: new Array(512).fill(0.2) }],
      };
    });

    await localIndexer.buildIndex([
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
    ]);

    expect(localIndexer.getPersons().find((person) => person.id === 'personA').name).toBe('Alice');
    expect(localIndexer._private.loadIndex().ignoredDuplicatePairs).toContain('personA:personB');
  });

  for (const handle of [null, '@target']) {
    it(`keeps a manual merge into ${handle || 'a handle-less person'} across rescans`, async () => {
      for (const name of ['a.jpg', 'b.jpg', 'c.jpg'])
        fs.writeFileSync(path.join(dataDir, name), 'bytes');
      const fixture = raceFixture('a.jpg');
      fixture.faces.push({
        ...fixture.faces[0],
        id: 'faceB',
        personId: 'personB',
        mediaUrl: '/media-files/b.jpg',
        embedding: new Array(512).fill(0.8),
      });
      fixture.persons[0].identityHandle = handle;
      fixture.faces[0].sourceHandle = handle;
      fixture.persons.push({
        id: 'personB',
        name: 'Person 2',
        nameSource: 'default',
        mediaUrls: ['/media-files/b.jpg'],
        centroid: new Array(512).fill(0.8),
        faceCount: 1,
      });
      fixture.indexed.push(createHash('sha1').update('b.jpg').digest('hex'));
      fixture.indexedUrls.push('/media-files/b.jpg');
      const localIndexer = seedRaceIndex(fixture);
      expect(localIndexer.mergePerson('personB', 'personA')).toBe(true);
      const history = require('../lib/sqliteStore').list('operation-history');
      const operation = history.find(
        (entry) => entry.sourceId === 'personB' && entry.targetId === 'personA',
      );
      expect(operation.before.persons).toHaveLength(2);
      expect(operation.after.persons).toHaveLength(1);
      expect(operation.before.faces.find((face) => face.id === 'faceB').personId).toBe('personB');
      expect(operation.after.faces.find((face) => face.id === 'faceB').pinnedPersonId).toBe(
        'personA',
      );
      expect(localIndexer.getOperationHistory()[0].before).toBeUndefined();
      useOneClusterPerFace();
      expect(
        (await localIndexer.buildIndex([{ url: '/media-files/c.jpg', type: 'image' }])).ok,
      ).toBe(true);
      const saved = localIndexer._private.loadIndex();
      expect(saved.faces.find((face) => face.id === 'faceB')).toMatchObject({
        personId: 'personA',
        pinnedPersonId: 'personA',
      });
      expect(saved.persons.some((person) => person.id === 'personB')).toBe(false);
      expect(localIndexer.getPersonWithFaces('personA').faces.map((face) => face.id)).toContain(
        'faceB',
      );
    });
  }

  it('retries clustering when a manual merge commits while the sidecar is running', async () => {
    for (const name of ['a.jpg', 'b.jpg', 'c.jpg'])
      fs.writeFileSync(path.join(dataDir, name), 'bytes');
    const fixture = raceFixture('a.jpg');
    fixture.faces.push({
      ...fixture.faces[0],
      id: 'faceB',
      personId: 'personB',
      mediaUrl: '/media-files/b.jpg',
      embedding: new Array(512).fill(0.8),
    });
    fixture.persons.push({
      id: 'personB',
      name: 'Person 2',
      nameSource: 'default',
      mediaUrls: ['/media-files/b.jpg'],
      centroid: new Array(512).fill(0.8),
      faceCount: 1,
    });
    fixture.indexed.push(createHash('sha1').update('b.jpg').digest('hex'));
    fixture.indexedUrls.push('/media-files/b.jpg');
    const localIndexer = seedRaceIndex(fixture);
    let merged = false;
    sidecar.clusterFaces.mockImplementation(async (faces) => {
      if (!merged) {
        expect(localIndexer.mergePerson('personB', 'personA')).toBe(true);
        merged = true;
      }
      return {
        ok: true,
        clusters: faces.map((face, i) => ({
          memberIdxs: [i],
          faceCount: 1,
          centroid: Array.from(face.embedding),
        })),
        noise: [],
      };
    });
    expect((await localIndexer.buildIndex([{ url: '/media-files/c.jpg', type: 'image' }])).ok).toBe(
      true,
    );
    expect(sidecar.clusterFaces).toHaveBeenCalledTimes(2);
    expect(sidecar.detectFaces).toHaveBeenCalledTimes(1);
    const saved = localIndexer._private.loadIndex();
    expect(saved.persons.some((person) => person.id === 'personB')).toBe(false);
    expect(saved.faces.find((face) => face.id === 'faceB')).toMatchObject({
      personId: 'personA',
      pinnedPersonId: 'personA',
    });
    expect(saved.indexedUrls).toContain('/media-files/c.jpg');
  });

  it('stops retrying clustering without overwriting continuously edited names', async () => {
    fs.writeFileSync(path.join(dataDir, 'a.jpg'), 'a');
    fs.writeFileSync(path.join(dataDir, 'b.jpg'), 'b');
    const localIndexer = seedRaceIndex(raceFixture('a.jpg'));
    let edits = 0;
    sidecar.clusterFaces.mockImplementation(async (faces) => {
      localIndexer.renamePerson('personA', `Editing ${++edits}`);
      return {
        ok: true,
        clusters: faces.map((_face, i) => ({ memberIdxs: [i], faceCount: 1, centroid: null })),
        noise: [],
      };
    });
    const result = await localIndexer.buildIndex([{ url: '/media-files/b.jpg', type: 'image' }]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Assignments kept changing');
    expect(sidecar.clusterFaces).toHaveBeenCalledTimes(4);
    expect(localIndexer.getPersonWithFaces('personA').name).toBe('Editing 4');
    expect(localIndexer._private.loadIndex().indexedUrls).not.toContain('/media-files/b.jpg');
  });

  it('keeps an unknown person reviewed across rescans and mid-cluster review clicks', async () => {
    fs.writeFileSync(path.join(dataDir, 'a.jpg'), 'bytes-a');
    fs.writeFileSync(path.join(dataDir, 'b.jpg'), 'bytes-b');
    const localIndexer = seedRaceIndex(raceFixture('a.jpg'));
    expect(localIndexer.setPersonQualityReviewed('personA', true)).toBe(true);
    expect(
      localIndexer.getPersons().find((person) => person.id === 'personA').qualityReviewedAt,
    ).toBeGreaterThan(0);
    useOneClusterPerFace();
    const first = await localIndexer.buildIndex([
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
    ]);
    expect(first.ok).toBe(true);
    expect(
      localIndexer.getPersons().find((person) => person.id === 'personA').qualityReviewedAt,
    ).toBeGreaterThan(0);

    fs.writeFileSync(path.join(dataDir, 'c.jpg'), 'bytes-c');
    sidecar.clusterFaces.mockImplementation(async (faces) => {
      expect(localIndexer.setPersonQualityReviewed('personA', false)).toBe(true);
      return {
        ok: true,
        clusters: faces.map((_face, i) => ({ memberIdxs: [i], faceCount: 1, centroid: null })),
        noise: [],
      };
    });
    const outcome = await localIndexer.buildIndex([
      { url: '/media-files/a.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
      { url: '/media-files/c.jpg', type: 'image' },
    ]);
    expect(outcome.ok).toBe(true);
    expect(
      localIndexer.getPersons().find((person) => person.id === 'personA').qualityReviewedAt,
    ).toBeNull();
    expect(localIndexer.setPersonQualityReviewed('personA', true)).toBe(true);
    expect(
      localIndexer.getPersons().find((person) => person.id === 'personA').qualityReviewedAt,
    ).toBeGreaterThan(0);
  });

  it('finds out what is new without reading the stored faces', async () => {
    fs.writeFileSync(path.join(dataDir, 'a.jpg'), 'bytes-a');
    fs.writeFileSync(path.join(dataDir, 'b.jpg'), 'bytes-b');
    const localIndexer = seedRaceIndex(raceFixture('a.jpg'));
    useOneClusterPerFace();
    const store = require('../lib/sqliteStore');
    const reads = [
      spyOn(store, 'get'),
      spyOn(store, 'readFaceIndex'),
      spyOn(store, 'readSharedFaceIndex'),
    ];
    const facesRead = () =>
      reads[0].mock.calls.some(([namespace]) => namespace === 'face-index') ||
      reads
        .slice(1)
        .some(({ mock }) => mock.calls.some(([fields]) => !fields || fields.includes('faces')));
    let readBeforeDetection;
    const detect = sidecar.detectFaces.getMockImplementation();
    sidecar.detectFaces.mockImplementation(async (...args) => {
      readBeforeDetection = facesRead();
      return detect(...args);
    });
    try {
      const files = ['a.jpg', 'b.jpg'].map((name) => ({
        url: `/media-files/${name}`,
        type: 'image',
      }));
      expect(await localIndexer.buildIndex(files)).toMatchObject({ ok: true, indexed: 1 });
      expect(readBeforeDetection).toBe(false);
      expect(facesRead()).toBe(true);
    } finally {
      for (const read of reads) read.mockRestore();
    }
    expect(localIndexer._private.loadIndex().faces).toHaveLength(2);
  });

  it('does not resurrect a media file deleted during another file detection', async () => {
    fs.writeFileSync(path.join(dataDir, 'doomed.jpg'), 'bytes-d');
    fs.writeFileSync(path.join(dataDir, 'b.jpg'), 'bytes-b');
    const fixture = raceFixture('doomed.jpg');
    fixture.faces[0].id = 'faceD';
    fixture.faces[0].personId = 'personD';
    fixture.persons[0].id = 'personD';
    const localIndexer = seedRaceIndex(fixture);
    useOneClusterPerFace();
    sidecar.detectFaces.mockImplementation(async () => {
      localIndexer.deleteMediaFile('/media-files/doomed.jpg');
      return {
        ok: true,
        faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: new Array(512).fill(0.2) }],
      };
    });

    await localIndexer.buildIndex([
      { url: '/media-files/doomed.jpg', type: 'image' },
      { url: '/media-files/b.jpg', type: 'image' },
    ]);

    const coverage = localIndexer.getFaceCoverage();
    expect(coverage.indexed).not.toContain('/media-files/doomed.jpg');
    expect(coverage.detected).not.toContain('/media-files/doomed.jpg');
    expect(localIndexer.getPersons().map((person) => person.id)).not.toContain('personD');
  });

  it('does not index a file deleted by the time its detection resolves', async () => {
    fs.writeFileSync(path.join(dataDir, 'vanishing.jpg'), 'bytes-v');
    const localIndexer = require('../lib/faceIndexer');
    useOneClusterPerFace();
    sidecar.detectFaces.mockImplementation(async () => {
      const faces = [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: new Array(512).fill(0.3) }];
      localIndexer.deleteMediaFile('/media-files/vanishing.jpg');
      return { ok: true, faces };
    });

    await localIndexer.buildIndex([{ url: '/media-files/vanishing.jpg', type: 'image' }]);

    const coverage = localIndexer.getFaceCoverage();
    expect(coverage.indexed).not.toContain('/media-files/vanishing.jpg');
    expect(coverage.detected).not.toContain('/media-files/vanishing.jpg');
  });

  it('removes vanished media from coverage and people without rerunning detection', async () => {
    fs.writeFileSync(path.join(dataDir, 'kept.jpg'), 'bytes-k');
    const fixture = raceFixture('kept.jpg');
    fixture.indexed.push(createHash('sha1').update('gone.jpg').digest('hex'));
    fixture.indexedUrls.push('/media-files/gone.jpg');
    fixture.faces.push({
      ...fixture.faces[0],
      id: 'faceGone',
      mediaUrl: '/media-files/gone.jpg',
    });
    fixture.persons[0].mediaUrls.push('/media-files/gone.jpg');
    fixture.persons[0].faceCount = 2;
    fixture.persons.push({
      ...fixture.persons[0],
      id: 'personOrphaned',
      name: 'Orphaned',
      mediaUrls: ['/media-files/gone.jpg'],
      faceCount: 1,
    });
    fixture.faces.push({
      ...fixture.faces[1],
      id: 'faceOrphaned',
      personId: 'personOrphaned',
    });
    const localIndexer = seedRaceIndex(fixture);

    await localIndexer.buildIndex([{ url: '/media-files/kept.jpg', type: 'image' }]);

    expect(sidecar.detectFaces).not.toHaveBeenCalled();
    expect(sidecar.clusterFaces).not.toHaveBeenCalled();
    expect(localIndexer.getFaceCoverage().indexed).toEqual(['/media-files/kept.jpg']);
    expect(localIndexer.getFaceCoverage().detected).toEqual(['/media-files/kept.jpg']);
    expect(localIndexer.getPersons().map((person) => person.id)).toEqual(['personA']);
    expect(localIndexer.getPersons()[0].mediaUrls).toEqual(['/media-files/kept.jpg']);
    expect(localIndexer.getPersons()[0].count).toBe(1);
  });

  it('prunes a missing person media URL when its malformed face was discarded', async () => {
    fs.writeFileSync(path.join(dataDir, 'kept.jpg'), 'bytes-k');
    const fixture = raceFixture('kept.jpg');
    fixture.faces.push({
      ...fixture.faces[0],
      id: 'malformedFace',
      mediaUrl: '/media-files/gone.jpg',
      embedding: [1, 2, 3],
    });
    fixture.persons[0].mediaUrls.push('/media-files/gone.jpg');
    fixture.persons[0].faceCount = 2;
    const localIndexer = seedRaceIndex(fixture);

    await localIndexer.buildIndex([{ url: '/media-files/kept.jpg', type: 'image' }]);

    expect(sidecar.detectFaces).not.toHaveBeenCalled();
    expect(sidecar.clusterFaces).not.toHaveBeenCalled();
    const persisted = require('../lib/sqliteStore').read('face-index');
    expect(persisted.persons).toHaveLength(1);
    expect(persisted.persons[0].mediaUrls).toEqual(['/media-files/kept.jpg']);
    expect(persisted.persons[0].faceCount).toBe(1);
  });

  it('keeps two merged handle-keyed people together after a rescan', async () => {
    for (const filename of ['alice.jpg', 'bob.jpg', 'new.jpg']) {
      fs.writeFileSync(path.join(dataDir, filename), `bytes-${filename}`);
    }
    const embeddingA = new Array(512).fill(0.1);
    const embeddingB = new Array(512).fill(0.9);
    const embeddingNew = new Array(512).fill(0.5);
    const hash = (filename) => createHash('sha1').update(filename).digest('hex');
    const fixture = {
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexed: [hash('alice.jpg'), hash('bob.jpg')],
      indexedUrls: ['/media-files/alice.jpg', '/media-files/bob.jpg'],
      faces: [
        {
          id: 'faceAlice',
          mediaUrl: '/media-files/alice.jpg',
          personId: 'personAlice',
          x: 0,
          y: 0,
          w: 10,
          h: 10,
          score: 0.9,
          qualityScore: 0.9,
          embedding: embeddingA,
          sourceHandle: '@alice',
        },
        {
          id: 'faceBob',
          mediaUrl: '/media-files/bob.jpg',
          personId: 'personBob',
          x: 0,
          y: 0,
          w: 10,
          h: 10,
          score: 0.9,
          qualityScore: 0.9,
          embedding: embeddingB,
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
    };
    const localIndexer = seedRaceIndex(fixture);
    sidecar.detectFaces.mockImplementation(async () => ({
      ok: true,
      faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
    }));
    useOneClusterPerFace();

    expect(localIndexer.mergePerson('personBob', 'personAlice')).toBe(true);
    await localIndexer.buildIndex([
      { url: '/media-files/alice.jpg', type: 'image', sourceHandle: '@alice' },
      { url: '/media-files/bob.jpg', type: 'image', sourceHandle: '@bob' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    const persons = localIndexer.getPersons();
    expect(persons.find((person) => person.name === '@bob')).toBeUndefined();
    expect(
      persons.filter((person) => person.mediaUrls.includes('/media-files/bob.jpg')),
    ).toHaveLength(1);
    const alice = persons.find((person) => person.id === 'personAlice');
    expect(alice.count).toBe(2);
    expect(alice.mediaUrls.sort()).toEqual(['/media-files/alice.jpg', '/media-files/bob.jpg']);
    expect(alice.sourceHandles.sort()).toEqual(['@alice', '@bob']);
    expect(localIndexer.getPersonWithFaces('personAlice').identityHandle).toBe('@alice');
    expect(persons).toHaveLength(2);
  });

  it('keeps a merged handle on a clustered person after a rescan', async () => {
    for (const filename of ['clustered.jpg', 'bob.jpg', 'new.jpg']) {
      fs.writeFileSync(path.join(dataDir, filename), `bytes-${filename}`);
    }
    const embeddingClustered = new Array(512).fill(0.1);
    const embeddingBob = new Array(512).fill(0.9);
    const embeddingNew = new Array(512).fill(0.5);
    const hash = (filename) => createHash('sha1').update(filename).digest('hex');
    const fixture = {
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexed: [hash('clustered.jpg'), hash('bob.jpg')],
      indexedUrls: ['/media-files/clustered.jpg', '/media-files/bob.jpg'],
      faces: [
        {
          id: 'faceClustered',
          mediaUrl: '/media-files/clustered.jpg',
          personId: 'personTarget',
          x: 0,
          y: 0,
          w: 10,
          h: 10,
          score: 0.9,
          qualityScore: 0.9,
          embedding: embeddingClustered,
        },
        {
          id: 'faceBob',
          mediaUrl: '/media-files/bob.jpg',
          personId: 'personBob',
          x: 0,
          y: 0,
          w: 10,
          h: 10,
          score: 0.9,
          qualityScore: 0.9,
          embedding: embeddingBob,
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
          centroid: embeddingBob,
          faceCount: 1,
          identityHandle: '@bob',
          sourceHandles: ['@bob'],
        },
      ],
    };
    const localIndexer = seedRaceIndex(fixture);
    sidecar.detectFaces.mockImplementation(async () => ({
      ok: true,
      faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
    }));
    sidecar.clusterFaces.mockImplementation(async (faces) => ({
      ok: true,
      clusters: [],
      noise: faces.map((_face, index) => index),
    }));

    expect(localIndexer.mergePerson('personBob', 'personTarget')).toBe(true);
    await localIndexer.buildIndex([
      { url: '/media-files/clustered.jpg', type: 'image' },
      { url: '/media-files/bob.jpg', type: 'image', sourceHandle: '@bob' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    const persons = localIndexer.getPersons();
    expect(persons.filter((person) => person.id === 'personTarget')).toHaveLength(1);
    const dave = persons.find((person) => person.id === 'personTarget');
    expect(dave.name).toBe('Dave');
    expect(dave.count).toBe(2);
    expect(dave.mediaUrls.sort()).toEqual(['/media-files/bob.jpg', '/media-files/clustered.jpg']);
    expect(dave.sourceHandles).toEqual(['@bob']);
    expect(localIndexer.getPersonWithFaces('personTarget').identityHandle).toBe('@bob');
    expect(persons).toHaveLength(2);
  });

  it('keeps a manually reassigned face pinned through a real rebuild', async () => {
    for (const filename of ['alice.jpg', 'bob.jpg', 'new.jpg']) {
      fs.writeFileSync(path.join(dataDir, filename), `bytes-${filename}`);
    }
    const embeddingA = new Array(512).fill(0.1);
    const embeddingB = new Array(512).fill(0.9);
    const embeddingNew = new Array(512).fill(0.5);
    const hash = (filename) => createHash('sha1').update(filename).digest('hex');
    const fixture = {
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexed: [hash('alice.jpg'), hash('bob.jpg')],
      indexedUrls: ['/media-files/alice.jpg', '/media-files/bob.jpg'],
      faces: [
        {
          id: 'faceAlice',
          mediaUrl: '/media-files/alice.jpg',
          personId: 'personAlice',
          embedding: embeddingA,
          qualityScore: 0.9,
        },
        {
          id: 'faceBob',
          mediaUrl: '/media-files/bob.jpg',
          personId: 'personBob',
          embedding: embeddingB,
          qualityScore: 0.9,
        },
      ],
      persons: [
        {
          id: 'personAlice',
          name: 'Alice',
          nameSource: 'custom',
          mediaUrls: ['/media-files/alice.jpg'],
          centroid: embeddingA,
          faceCount: 1,
        },
        {
          id: 'personBob',
          name: 'Bob',
          nameSource: 'custom',
          mediaUrls: ['/media-files/bob.jpg'],
          centroid: embeddingB,
          faceCount: 1,
        },
      ],
    };
    const localIndexer = seedRaceIndex(fixture);
    const clusteredFaces = [];
    sidecar.detectFaces.mockImplementation(async () => ({
      ok: true,
      faces: [{ x: 0, y: 0, w: 10, h: 10, score: 0.9, embedding: embeddingNew }],
    }));
    sidecar.clusterFaces.mockImplementation(async (faces) => {
      clusteredFaces.push(...faces);
      return { ok: true, clusters: [], noise: faces.map((_face, index) => index) };
    });

    expect(localIndexer.reassignFace('faceAlice', 'personBob')).toBe(true);
    expect(localIndexer.getPersons().find((person) => person.id === 'personAlice')).toBeUndefined();
    await localIndexer.buildIndex([
      { url: '/media-files/alice.jpg', type: 'image' },
      { url: '/media-files/bob.jpg', type: 'image' },
      { url: '/media-files/new.jpg', type: 'image' },
    ]);

    expect(clusteredFaces).toHaveLength(2);
    expect(clusteredFaces.some((face) => face.id === 'faceAlice')).toBe(false);
    expect(clusteredFaces.some((face) => face.id === 'faceBob')).toBe(true);
    const persons = localIndexer.getPersons();
    expect(persons.find((person) => person.id === 'personAlice')).toBeUndefined();
    const bob = persons.find((person) => person.id === 'personBob');
    expect(bob.name).toBe('Bob');
    expect(bob.count).toBe(2);
    expect(bob.mediaUrls.sort()).toEqual(['/media-files/alice.jpg', '/media-files/bob.jpg']);
    expect(persons).toHaveLength(2);
  });

  it('keeps a favorited handle keyed person through a matching rebuild', async () => {
    const fixture = {
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexed: [],
      indexedUrls: [],
      faces: [],
      persons: [
        {
          id: 'personAlice',
          name: '@alice',
          nameSource: 'handle',
          identityHandle: '@alice',
          sourceHandles: ['@alice'],
          mediaUrls: ['/media-files/alice.jpg'],
          centroid: new Array(512).fill(0.1),
          faceCount: 1,
        },
      ],
    };
    const localIndexer = seedRaceIndex(fixture);
    const photo = await sharp({
      create: { width: 160, height: 160, channels: 3, background: '#808080' },
    })
      .jpeg()
      .toBuffer();
    fs.writeFileSync(path.join(dataDir, 'alice.jpg'), photo);
    localIndexer.toggleFavoritePerson('personAlice');
    useOneClusterPerFace();
    sidecar.detectFaces.mockImplementation(async () => ({
      ok: true,
      faces: [{ x: 10, y: 10, w: 80, h: 80, score: 0.9, embedding: new Array(512).fill(0.1) }],
    }));

    await localIndexer.buildIndex([
      { url: '/media-files/alice.jpg', type: 'image', sourceHandle: '@alice' },
    ]);

    const [alice] = localIndexer.getPersons();
    expect(localIndexer.getPersons()).toHaveLength(1);
    expect(alice).toMatchObject({ id: 'personAlice', favorite: true });
    expect(localIndexer.getFavoritePersonIds()).toEqual(['personAlice']);
  });
});

describe('regenerating portraits from stored detections', () => {
  async function seed() {
    await sharp({ create: { width: 160, height: 160, channels: 3, background: '#789abc' } })
      .jpeg()
      .toFile(path.join(dataDir, 'photo.jpg'));
    await indexer.buildIndex([{ url: '/media-files/photo.jpg', type: 'image' }]);
    const store = require('../lib/sqliteStore');
    const [face] = store.readFaceIndex(['faces']).faces;
    const cover = path.join(dataDir, '.rollcall', face.personId + '.jpg');
    const crop = path.join(dataDir, '.rollcall', face.id + '.jpg');
    store.updateFaceIndexEntity('faces', face.id, (row) => delete row.portraitScore);
    fs.writeFileSync(cover, 'old');
    fs.writeFileSync(crop, 'old');
    sidecar.detectFaces.mockClear();
    sidecar.clusterFaces.mockClear();
    return { store, face, cover, crop };
  }

  it('queues behind indexing, refuses duplicate starts and cancels without publishing', async () => {
    const { cover } = await seed();
    const { createPortraitJob } = require('../lib/portraitRefresh');
    const job = createPortraitJob(() => true);
    expect(job.start()).toBe(true);
    expect(job.start()).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(job.status().state).toBe('waiting');
    expect(job.cancel('stale')).toBe(false);
    expect(job.status().state).toBe('waiting');
    expect(job.cancel(job.status().jobId)).toBe(true);
    await job.finished();
    expect(job.status()).toMatchObject({ state: 'cancelled', updated: 0, running: false });
    expect(fs.readFileSync(cover, 'utf8')).toBe('old');
  });

  it('resumes after a scan and publishes a complete set from the running process', async () => {
    const { cover, face } = await seed();
    const { createPortraitJob } = require('../lib/portraitRefresh');
    let indexing = true;
    const job = createPortraitJob(() => indexing);
    job.start(face.personId);
    await new Promise((resolve) => setImmediate(resolve));
    expect(job.status().state).toBe('waiting');
    indexing = false;
    await job.finished();
    expect(job.status()).toMatchObject({
      state: 'complete',
      updated: 1,
      done: 1,
      total: 1,
      running: false,
    });
    expect((await sharp(cover).metadata()).width).toBe(320);
    expect(sidecar.detectFaces).not.toHaveBeenCalled();
  });

  it('discards staged work if a cover is pinned while the crop is being rendered', async () => {
    const { cover, store, face, crop } = await seed();
    const { createPortraitJob } = require('../lib/portraitRefresh');
    const quality = require('../lib/imageQuality');
    const scoring = spyOn(quality, 'scorePortrait').mockImplementationOnce(async () => {
      store.updateFaceIndexEntity(
        'persons',
        face.personId,
        (row) => (row.pinnedCoverFaceId = face.id),
      );
      return 0.92;
    });
    try {
      const job = createPortraitJob(() => false);
      job.start(face.personId);
      await job.finished();
      expect(job.status()).toMatchObject({ state: 'complete', skipped: 1, updated: 0 });
      expect(fs.readFileSync(cover, 'utf8')).toBe('old');
      expect(fs.readFileSync(crop, 'utf8')).toBe('old');
    } finally {
      scoring.mockRestore();
    }
  });

  it('yields during comparisons, preserves grouping and honors cancellation', async () => {
    const faces = Array.from({ length: 100 }, (_, i) => ({
      embedding: Array.from({ length: 512 }, (_, j) => Number(j === i)),
    }));
    const { groupByLook, groupByLookAsync } = indexer._private;
    const checkpoint = mock(async () => true);
    expect(await groupByLookAsync(faces, checkpoint)).toEqual(groupByLook(faces));
    expect(checkpoint.mock.calls.length).toBeGreaterThan(1);
    expect(await groupByLookAsync(faces, async () => false)).toBeNull();
  });

  it('rolls back crops and scores when publication fails after replacing a face', async () => {
    const { store, face, cover, crop } = await seed();
    const { regenerate } = require('../lib/portraitRefresh');
    const rename = fs.renameSync;
    let replaced = false;
    const fault = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === cover && replaced) {
        replaced = false;
        throw new Error('publish failed');
      }
      rename(from, to);
      if (to === crop) replaced = true;
    });
    try {
      await expect(regenerate({ apply: true })).rejects.toThrow('publish failed');
    } finally {
      fault.mockRestore();
    }
    expect(fs.readFileSync(crop, 'utf8')).toBe('old');
    expect(fs.readFileSync(cover, 'utf8')).toBe('old');
    expect(store.readFaceIndexEntity('faces', face.id).portraitScore).toBeUndefined();
  });

  it('batches scores for multiple faces without per-face metadata reads', async () => {
    const { store, face } = await seed();
    const snapshot = store.read('face-index');
    snapshot.faces.push({
      ...snapshot.faces[0],
      id: 'face_second',
      cropUrl: '/api/media/face/face_second.jpg',
    });
    store.set('face-index', snapshot);
    const update = spyOn(store, 'updateFaceIndexEntity');
    try {
      const { regenerate } = require('../lib/portraitRefresh');
      expect(await regenerate({ apply: true })).toMatchObject({ updated: 1 });
      expect(update).not.toHaveBeenCalled();
      const rows = store.readFacesOf([], [face.personId]);
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.portraitScore).toBeGreaterThan(0);
    } finally {
      update.mockRestore();
    }
  });

  it('runs the offline command as a dry run unless --apply is given', async () => {
    const { cover, face } = await seed();
    const run = (...args) =>
      spawnSync(
        process.execPath,
        [path.join(import.meta.dir, '../scripts/regenerate-portraits.js'), ...args],
        { encoding: 'utf8', env: { ...process.env } },
      );
    const plan = run();
    expect(plan.stderr).toBe('');
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain('Dry run');
    expect(fs.readFileSync(cover, 'utf8')).toBe('old');

    const unknown = run('--person', 'absent', '--apply');
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain('Unknown person');
    expect(fs.readFileSync(cover, 'utf8')).toBe('old');

    const applied = run('--person', face.personId, '--apply');
    expect(applied.stderr).toBe('');
    expect(applied.status).toBe(0);
    expect(applied.stdout).toContain('Applied');
    expect((await sharp(cover).metadata()).width).toBe(320);
  });

  it('plans without writing and rebuilds only the JPEGs and portrait score', async () => {
    const { store, face, cover, crop } = await seed();
    const before = store.readFaceIndex(['persons', 'faces']);
    const { regenerate } = require('../lib/portraitRefresh');
    expect(await regenerate({})).toMatchObject({ eligible: 1, updated: 0 });
    expect(fs.readFileSync(cover, 'utf8')).toBe('old');
    expect(fs.readFileSync(crop, 'utf8')).toBe('old');
    expect(store.readFaceIndex(['persons', 'faces'])).toEqual(before);
    expect(await regenerate({ apply: true, personId: face.personId })).toMatchObject({
      updated: 1,
      failed: 0,
    });
    expect(fs.readFileSync(cover)).toEqual(fs.readFileSync(crop));
    expect((await sharp(cover).metadata()).width).toBe(320);
    const after = store.readFaceIndex(['persons', 'faces']);
    expect(after.faces[0].portraitScore).toBeGreaterThan(0);
    delete after.faces[0].portraitScore;
    expect(after).toEqual(before);
    expect(sidecar.detectFaces).not.toHaveBeenCalled();
    expect(sidecar.clusterFaces).not.toHaveBeenCalled();
  });

  const videoTest = spawnSync('ffmpeg', ['-version']).status === 0 ? it : it.skip;
  videoTest('seeks to the stored video time without detecting faces again', async () => {
    const { store, face, cover } = await seed();
    const { regenerate } = require('../lib/portraitRefresh');
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=160x160:d=1',
      '-f',
      'lavfi',
      '-i',
      'color=blue:s=160x160:d=1',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v',
      'mpeg4',
      path.join(dataDir, 'sample.mp4'),
    ]);
    store.updateFaceIndexEntity('faces', face.id, (row) =>
      Object.assign(row, { mediaUrl: '/media-files/sample.mp4', frameSec: 1.5 }),
    );
    expect(await regenerate({ apply: true })).toMatchObject({ updated: 1 });
    const pixel = await sharp(cover).resize(1, 1).raw().toBuffer();
    expect(pixel[2]).toBeGreaterThan(240);
    expect(sidecar.detectFaces).not.toHaveBeenCalled();
  });

  it('preserves manual covers and leaves missing sources untouched', async () => {
    const { store, face, cover, crop } = await seed();
    const { regenerate } = require('../lib/portraitRefresh');
    store.updateFaceIndexEntity(
      'persons',
      face.personId,
      (row) => (row.pinnedCoverFaceId = face.id),
    );
    expect(await regenerate({ apply: true })).toMatchObject({ pinned: 1, updated: 0 });
    store.updateFaceIndexEntity('persons', face.personId, (row) => (row.pinnedCoverFaceId = null));
    fs.unlinkSync(path.join(dataDir, 'photo.jpg'));
    expect(await regenerate({ apply: true })).toMatchObject({ failed: 1, updated: 0 });
    expect(fs.readFileSync(cover, 'utf8')).toBe('old');
    expect(fs.readFileSync(crop, 'utf8')).toBe('old');
    await expect(regenerate({ personId: 'absent', apply: true })).rejects.toThrow('Unknown person');
  });
});
