import { afterAll, describe, expect, it, mock } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import process from 'node:process';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const { faceVector: vector } = require('../tests/helpers/faceVector');
const originalDataDir = process.env.ROLLCALL_DATA_DIR;
const originalMediaDir = process.env.ROLLCALL_MEDIA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-bun-indexer-'));
process.env.ROLLCALL_DATA_DIR = dataDir;
process.env.ROLLCALL_MEDIA_DIR = dataDir;

const { computeFaceQualityScore, computePersonConfidence } = require('../lib/faceIndexer');

afterAll(() => {
  require('../lib/sqliteStore').close();
  if (originalDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
  else process.env.ROLLCALL_DATA_DIR = originalDataDir;
  if (originalMediaDir === undefined) delete process.env.ROLLCALL_MEDIA_DIR;
  else process.env.ROLLCALL_MEDIA_DIR = originalMediaDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('faceIndexer under bun:test', () => {
  it('returns zero confidence for fewer than two descriptors', () => {
    expect(computePersonConfidence({ descriptors: [new Float32Array([1, 2])] })).toBe(0);
    expect(computePersonConfidence({ descriptors: [] })).toBe(0);
  });

  it('returns zero confidence for identical descriptors', () => {
    const descriptor = new Float32Array([0, 0, 0, 0]);
    expect(computePersonConfidence({ descriptors: [descriptor, descriptor] })).toBe(0);
  });

  it('averages pairwise descriptor distances', () => {
    const descriptors = [
      new Float32Array([0, 0]),
      new Float32Array([3, 4]),
      new Float32Array([0, 0]),
    ];
    expect(computePersonConfidence({ descriptors })).toBeCloseTo(10 / 3, 5);
  });

  it('scores a large, confident face higher than a tiny elongated face', () => {
    const good = computeFaceQualityScore({ score: 0.95, w: 140, h: 140 });
    const poor = computeFaceQualityScore({ score: 0.6, w: 20, h: 100 });
    expect(good).toBeGreaterThan(poor);
  });

  it('returns zero for a missing face', () => {
    expect(computeFaceQualityScore(null)).toBe(0);
  });

  it('persists query criteria and removes a saved collection by id', () => {
    const indexer = require('../lib/faceIndexer');
    const collection = indexer.saveCollection('Trip faces', {
      search: 'coast',
      tag: '#travel',
      coverage: 'faces',
      sort: 'date-desc',
    });

    expect(collection).toMatchObject({ name: 'Trip faces', filters: { tag: '#travel' } });
    expect(indexer.getSavedCollections()).toEqual([collection]);
    const updated = indexer.updateSavedCollection(collection.id, 'Recent videos', {
      search: 'coast',
      vault: 'vaulted',
      type: 'video',
      date: 'month',
    });
    expect(updated).toMatchObject({
      id: collection.id,
      name: 'Recent videos',
      filters: { vault: 'vaulted', type: 'video', date: 'month' },
    });
    expect(indexer.getSavedCollections()).toEqual([updated]);
    expect(indexer.deleteSavedCollection(collection.id)).toBe(true);
    expect(indexer.getSavedCollections()).toEqual([]);
  });

  it('preserves saved-collection edits made while clustering an index run', async () => {
    const faceSidecar = require('../lib/faceSidecarClient');
    const indexer = require('../lib/faceIndexer');
    const original = {
      health: faceSidecar.health,
      detectFaces: faceSidecar.detectFaces,
      clusterFaces: faceSidecar.clusterFaces,
    };

    const photo = await sharp({
      create: { width: 240, height: 240, channels: 3, background: '#808080' },
    })
      .jpeg()
      .toBuffer();
    fs.writeFileSync(path.join(dataDir, 'photo.jpg'), photo);
    const doomed = indexer.saveCollection('Doomed', { search: 'a' });
    let created;
    faceSidecar.health = mock(() => Promise.resolve({ ok: true }));
    faceSidecar.detectFaces = mock(() =>
      Promise.resolve({
        ok: true,
        faces: [
          { x: 100, y: 150, w: 120, h: 160, score: 0.9, embedding: new Array(512).fill(0.1) },
        ],
      }),
    );
    faceSidecar.clusterFaces = mock(async () => {
      created = indexer.saveCollection('Created mid-cluster', { search: 'b' });
      indexer.deleteSavedCollection(doomed.id);
      return { ok: true, clusters: [], noise: [0] };
    });

    try {
      await indexer.buildIndex([{ url: '/media-files/photo.jpg', type: 'image' }]);

      expect(faceSidecar.clusterFaces).toHaveBeenCalled();
      expect(indexer.getSavedCollections().map((collection) => collection.id)).toEqual([
        created.id,
      ]);
    } finally {
      faceSidecar.health = original.health;
      faceSidecar.detectFaces = original.detectFaces;
      faceSidecar.clusterFaces = original.clusterFaces;
    }
  });

  it('finds people by any handle they own, ignoring case and a leading @', () => {
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        persons: [
          { id: 'alice', name: 'Alice', identityHandle: '@Alice' },
          { id: 'bob', name: 'Bob', identityHandle: 'bob', mergedHandleAliases: ['@bobby'] },
          { id: 'carol', name: 'Carol', sourceHandles: ['@carol'] },
          { id: 'faces-only', name: 'Person 4', sourceHandles: [] },
        ],
        faces: [],
      }),
    );
    require('../lib/sqliteStore').remove('face-index');
    delete require.cache[require.resolve('../lib/faceIndexer')];
    const { personIdsForHandles } = require('../lib/faceIndexer');
    expect(personIdsForHandles(['alice'])).toEqual(['alice']);
    expect(personIdsForHandles(['@BOBBY'])).toEqual(['bob']);
    expect(personIdsForHandles(['Carol', 'nobody'])).toEqual(['carol']);
    expect(personIdsForHandles([null, '', '@'])).toEqual([]);
  });

  it('reloads the module and flags only handle-less auto-named people as unidentified', () => {
    fs.writeFileSync(
      path.join(dataDir, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        persons: [
          { id: 'handle', name: '@alice', nameSource: 'default', identityHandle: 'alice' },
          { id: 'merged', name: '@bob', nameSource: 'default', sourceHandles: ['bob'] },
          { id: 'cluster', name: 'Person 3', nameSource: 'default', sourceHandles: [] },
          { id: 'renamed', name: 'Person 5', nameSource: 'custom' },
          { id: 'legacy', name: 'Person 7' },
          { id: 'legacy-named', name: 'Carol' },
        ],
        faces: [],
      }),
    );

    require('../lib/sqliteStore').remove('face-index');
    delete require.cache[require.resolve('../lib/faceIndexer')];
    const { getPersons } = require('../lib/faceIndexer');
    const flags = Object.fromEntries(
      getPersons().map((person) => [person.id, person.isUnidentified]),
    );

    expect(flags).toEqual({
      handle: false,
      merged: false,
      cluster: true,
      renamed: false,
      legacy: true,
      'legacy-named': false,
    });
  });

  it('suggests two persons whose centroids are close', () => {
    const indexer = loadIndexFixture([
      { id: 'p1', name: 'Alice', faceCount: 3, centroid: vector(0) },
      { id: 'p2', name: '@alice_alt', faceCount: 2, centroid: vector(0.1) },
    ]);

    const { suggestions, capped } = indexer.getDuplicatePersonSuggestions();

    expect(capped).toBe(false);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({
      personA: { id: 'p1', name: 'Alice', faceCount: 3 },
      personB: { id: 'p2', name: '@alice_alt', faceCount: 2 },
    });
    expect(suggestions[0].distance).toBeCloseTo(0.1, 5);
    expect(suggestions[0].confidence).toBeGreaterThan(0.9);
  });

  it('keeps a dismissed duplicate pair hidden after reloading faceIndexer', () => {
    const indexer = loadIndexFixture([
      { id: 'p1', name: 'Alice', faceCount: 3, centroid: vector(0) },
      { id: 'p2', name: '@alice_alt', faceCount: 2, centroid: vector(0.1) },
    ]);
    expect(indexer.dismissDuplicatePersonSuggestion('p1', 'p2')).toBe(true);

    delete require.cache[require.resolve('../lib/faceIndexer')];
    const reloaded = require('../lib/faceIndexer');
    expect(reloaded.getDuplicatePersonSuggestions().suggestions).toEqual([]);
  });

  it('does not suggest persons whose centroids are far apart', () => {
    const indexer = loadIndexFixture([
      { id: 'p1', name: 'Alice', faceCount: 3, centroid: vector(0) },
      { id: 'p2', name: 'Bob', faceCount: 2, centroid: vector(10) },
    ]);

    expect(indexer.getDuplicatePersonSuggestions().suggestions).toEqual([]);
  });

  it('applies the 54 percent confidence floor', () => {
    const config = require('../lib/config');
    const originalEpsilon = config.ROLLCALL_CLUSTER_EPSILON;
    config.ROLLCALL_CLUSTER_EPSILON = 0.6;
    try {
      const indexer = loadIndexFixture([
        { id: 'in1', name: 'In 1', faceCount: 2, centroid: vector(0) },
        { id: 'in2', name: 'In 2', faceCount: 2, centroid: vector(0.55) },
        { id: 'out1', name: 'Out 1', faceCount: 2, centroid: vector(10) },
        { id: 'out2', name: 'Out 2', faceCount: 2, centroid: vector(10.56) },
      ]);

      const { suggestions } = indexer.getDuplicatePersonSuggestions();

      expect(suggestions.map((pair) => [pair.personA.id, pair.personB.id])).toEqual([
        ['in1', 'in2'],
      ]);
      expect(suggestions[0].confidence).toBeCloseTo(1 - 0.55 / 1.2, 5);
    } finally {
      config.ROLLCALL_CLUSTER_EPSILON = originalEpsilon;
    }
  });

  it('persists media favorites, rejects invalid URLs, and clears a favorite on deletion', () => {
    const indexer = loadIndexFixture([]);
    expect(indexer.getFavorites()).toEqual([]);
    expect(indexer.isFavorite('/media-files/photo.jpg')).toBe(false);
    expect(indexer.toggleFavorite('/media-files/photo.jpg')).toBe(true);
    expect(indexer.isFavorite('/media-files/photo.jpg')).toBe(true);
    expect(indexer.toggleFavorite('/media-files/photo.jpg')).toBe(false);
    expect(indexer.toggleFavorite('not-a-url')).toBeNull();

    indexer.toggleFavorite('/media-files/photo.jpg');
    indexer.toggleFavorite('/media-files/photo2.jpg');
    expect(require('../lib/sqliteStore').read('face-index').favorites).toEqual([
      '/media-files/photo.jpg',
      '/media-files/photo2.jpg',
    ]);
    expect(indexer.deleteMediaFile('/media-files/photo.jpg').ok).toBe(true);
    expect(indexer.getFavorites()).toEqual(['/media-files/photo2.jpg']);
  });

  it('toggles person favorites and exposes them through both person views', () => {
    const indexer = loadIndexFixture([
      { id: 'p1', name: 'Alice', mediaUrls: [] },
      { id: 'p2', name: 'Bob', mediaUrls: [] },
    ]);

    expect(indexer.toggleFavoritePerson('missing')).toBeNull();
    expect(indexer.toggleFavoritePerson('p1')).toBe(true);
    expect(indexer.isFavoritePerson('p1')).toBe(true);
    expect(indexer.getFavoritePersonIds()).toEqual(['p1']);
    expect(indexer.getPersons().map((person) => [person.id, person.favorite])).toEqual([
      ['p1', true],
      ['p2', false],
    ]);
    expect(indexer.getPersonWithFaces('p1').favorite).toBe(true);
    expect(indexer.getPersonWithFaces('p2').favorite).toBe(false);
    expect(require('../lib/sqliteStore').read('face-index').favoritePersons).toEqual(['p1']);
    expect(indexer.toggleFavoritePerson('p1')).toBe(false);
  });

  it('moves a source favorite to its surviving merge target', () => {
    const indexer = loadIndexFixture([
      { id: 'source', name: 'Alice', mediaUrls: ['/media-files/a.jpg'] },
      { id: 'target', name: 'Bob', mediaUrls: ['/media-files/b.jpg'] },
    ]);

    indexer.toggleFavoritePerson('source');
    expect(indexer.mergePerson('source', 'target')).toBe(true);
    expect(indexer.getFavoritePersonIds()).toEqual(['target']);
    expect(indexer.toggleFavoritePerson('target')).toBe(false);
    expect(indexer.getFavoritePersonIds()).toEqual([]);
  });

  it('deletes a media file and its face crop while retaining a person with remaining faces', () => {
    const { facesDir, indexer } = seedDeleteIndex();

    expect(indexer.deleteMediaFile('/media-files/multi.jpg')).toEqual({
      ok: true,
      rel: 'multi.jpg',
    });
    expect(fs.existsSync(path.join(dataDir, 'multi.jpg'))).toBe(false);
    expect(indexer.getPersons()).toMatchObject([
      { id: 'personA', mediaUrls: ['/media-files/solo-a.jpg'], count: 1 },
    ]);
    expect(indexer.getFaceCoverage().indexed).toEqual(['/media-files/solo-a.jpg']);
    expect(indexer.getFaceCoverage().detected).toEqual(['/media-files/solo-a.jpg']);
    expect(fs.existsSync(path.join(facesDir, 'face-multi.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(facesDir, 'face-solo-a.jpg'))).toBe(true);
  });

  it('returns each face crop and pin state with its person', () => {
    const { indexer } = seedDeleteIndex();

    expect(indexer.getPersonWithFaces('personA').faces).toEqual([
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
    expect(indexer.getPersonWithFaces('missing')).toBeNull();
  });

  it('rejects one face while keeping its media file and remaining person faces', () => {
    const { facesDir, indexer } = seedDeleteIndex();

    expect(indexer.rejectFace('face2')).toBe(true);
    expect(indexer.getPersons()).toMatchObject([
      { id: 'personA', mediaUrls: ['/media-files/multi.jpg'], count: 1 },
    ]);
    expect(indexer.getPersonWithFaces('personA').faces.map((face) => face.id)).toEqual(['face1']);
    expect(fs.existsSync(path.join(facesDir, 'face-solo-a.jpg'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'solo-a.jpg'))).toBe(true);
  });

  it('sets a manual face cover and toggles back to the best quality crop', () => {
    const { facesDir, indexer } = seedDeleteIndex();

    expect(indexer.setFaceCover('face2')).toEqual({ ok: true, cover: true });
    expect(
      indexer.getPersonWithFaces('personA').faces.map((face) => [face.id, face.isCover]),
    ).toEqual([
      ['face1', false],
      ['face2', true],
    ]);
    expect(fs.readFileSync(path.join(facesDir, 'personA.jpg'), 'utf8')).toBe('face-solo-a.jpg');

    expect(indexer.setFaceCover('face2')).toEqual({ ok: true, cover: false });
    expect(
      indexer.getPersonWithFaces('personA').faces.find((face) => face.id === 'face2').isCover,
    ).toBe(false);
    expect(fs.readFileSync(path.join(facesDir, 'personA.jpg'), 'utf8')).toBe('face-multi.jpg');
  });

  it('reassigns a face, updates both people, and preserves its pin when unpinned', () => {
    const { indexer } = seedDeleteIndex({ includeSecondPerson: true });

    expect(indexer.reassignFace('face2', 'personB')).toBe(true);
    const persons = indexer.getPersons();
    expect(persons.find((person) => person.id === 'personA')).toMatchObject({
      count: 1,
      mediaUrls: ['/media-files/multi.jpg'],
    });
    expect(persons.find((person) => person.id === 'personB')).toMatchObject({
      count: 2,
      mediaUrls: ['/media-files/solo-b.jpg', '/media-files/solo-a.jpg'],
    });
    expect(
      indexer.getPersonWithFaces('personB').faces.find((face) => face.id === 'face2').pinned,
    ).toBe(true);

    expect(indexer.unpinFace('face2')).toBe(true);
    expect(indexer.getPersonWithFaces('personB').faces.map((face) => face.id)).toContain('face2');
    expect(
      indexer.getPersonWithFaces('personB').faces.find((face) => face.id === 'face2').pinned,
    ).toBe(false);
  });

  it('removes a person when its last face is rejected and rejects invalid reassignment targets', () => {
    const { facesDir, indexer } = seedDeleteIndex({ includeSecondPerson: true });

    expect(indexer.rejectFace('face3')).toBe(true);
    expect(indexer.getPersons().map((person) => person.id)).toEqual(['personA']);
    expect(fs.existsSync(path.join(facesDir, 'personB.jpg'))).toBe(false);
    expect(indexer.reassignFace('missing', 'personA')).toBe(false);
    expect(indexer.reassignFace('face1', 'missing')).toBe(false);
    expect(indexer.unpinFace('face1')).toBe(false);
  });
});

function loadIndexFixture(persons) {
  require('../lib/sqliteStore').remove('face-index');
  fs.writeFileSync(
    path.join(dataDir, 'rollcall-index.json'),
    JSON.stringify({ version: 2, model: 'buffalo_l', dim: 512, indexed: [], faces: [], persons }),
  );
  delete require.cache[require.resolve('../lib/faceIndexer')];
  return require('../lib/faceIndexer');
}

function seedDeleteIndex({ includeSecondPerson = false } = {}) {
  require('../lib/sqliteStore').remove('face-index');
  const facesDir = path.join(dataDir, '.rollcall');
  fs.mkdirSync(facesDir, { recursive: true });
  const mediaFiles = includeSecondPerson
    ? ['multi.jpg', 'solo-a.jpg', 'solo-b.jpg']
    : ['multi.jpg', 'solo-a.jpg'];
  for (const filename of mediaFiles) {
    fs.writeFileSync(path.join(dataDir, filename), 'media fixture');
  }
  const cropFiles = includeSecondPerson
    ? ['face-multi.jpg', 'face-solo-a.jpg', 'face-solo-b.jpg', 'personA.jpg', 'personB.jpg']
    : ['face-multi.jpg', 'face-solo-a.jpg', 'personA.jpg'];
  for (const filename of cropFiles) fs.writeFileSync(path.join(facesDir, filename), filename);
  const embedding = (value) => Array(512).fill(value);
  fs.writeFileSync(
    path.join(dataDir, 'rollcall-index.json'),
    JSON.stringify({
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexed: [],
      indexedUrls: includeSecondPerson
        ? ['/media-files/multi.jpg', '/media-files/solo-a.jpg', '/media-files/solo-b.jpg']
        : ['/media-files/multi.jpg', '/media-files/solo-a.jpg'],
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
        ...(includeSecondPerson
          ? [
              {
                id: 'face3',
                mediaUrl: '/media-files/solo-b.jpg',
                personId: 'personB',
                embedding: embedding(0.9),
                qualityScore: 0.7,
                cropUrl: '/api/media/face/face-solo-b.jpg',
              },
            ]
          : []),
      ],
      persons: [
        {
          id: 'personA',
          name: 'Alice',
          faceUrl: '/api/media/face/personA.jpg',
          mediaUrls: ['/media-files/multi.jpg', '/media-files/solo-a.jpg'],
          faceCount: 2,
        },
        ...(includeSecondPerson
          ? [
              {
                id: 'personB',
                name: 'Bob',
                faceUrl: '/api/media/face/personB.jpg',
                mediaUrls: ['/media-files/solo-b.jpg'],
                faceCount: 1,
              },
            ]
          : []),
      ],
    }),
  );
  delete require.cache[require.resolve('../lib/faceIndexer')];
  return { facesDir, indexer: require('../lib/faceIndexer') };
}
