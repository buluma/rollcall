'use strict';

jest.mock('../lib/logger', () => ({
  custom: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('./helpers/nativeFetchRequest');
const { createFaceRoutes } = require('../lib/faceRoutes');
const mergeLogger = require('../lib/logger');

function buildApp(facesBuildIndex, overrides = {}, routesFactory = createFaceRoutes) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/media',
    routesFactory({
      mediaDataDir: '/media',
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/a.jpg', type: 'image' });
      },
      mediaExts: new Map([['.jpg', 'image']]),
      facesBuildIndex,
      facesStatus: () => ({
        running: false,
        done: 0,
        total: 0,
        phase: 'idle',
        error: null,
      }),
      getPersons: () => [],
      getFaceCoverage: () => ({ indexed: [], detected: [] }),
      getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
      renamePerson: () => true,
      mergePerson: () => true,
      deletePerson: () => true,
      getPersonWithFaces: () => null,
      rejectFace: () => true,
      reassignFace: () => true,
      unpinFace: () => true,
      setFaceCover: () => ({ ok: true, cover: true }),
      deleteMediaFile: () => ({ ok: true }),
      linkPersonJid: () => true,
      getFavorites: () => [],
      toggleFavorite: () => true,
      getMediaForPerson: () => null,
      ...overrides,
    }),
  );
  return app;
}

// POST /index-faces used to call buildIndex() directly and .catch(() => {})
// the outcome — a { busy: true } result (another run already in progress)
// meant the scanned files were silently dropped with nobody ever retrying
// them, while the response still claimed { started: true }.
describe('POST /index-faces does not drop a batch when buildIndex reports busy', () => {
  test('a busy outcome is retried until buildIndex actually runs', async () => {
    const facesBuildIndex = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, busy: true })
      .mockResolvedValueOnce({
        ok: true,
        indexed: 1,
        skipped: [],
        retryable: false,
      });

    const app = buildApp(facesBuildIndex);

    const res = await request(app).post('/api/media/index-faces');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ started: true, total: 1 });

    // The queue drains asynchronously after the response is sent.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    expect(facesBuildIndex).toHaveBeenCalledTimes(2);
    expect(facesBuildIndex).toHaveBeenNthCalledWith(1, [
      { url: '/media-files/a.jpg', type: 'image' },
    ]);
    expect(facesBuildIndex).toHaveBeenNthCalledWith(2, [
      { url: '/media-files/a.jpg', type: 'image' },
    ]);
  });
});

describe('GET /persons unknown-people filter', () => {
  test('returns only people whose generated-name provenance is unidentified', async () => {
    const app = buildApp(jest.fn(), {
      getPersons: () => [
        { id: 'p1', name: 'Person 1', count: 4, isUnidentified: true },
        // A custom literal "Person 5" must remain out of the inbox.
        { id: 'p2', name: 'Person 5', count: 3, isUnidentified: false },
        { id: 'p3', name: 'Alice', count: 2, isUnidentified: false },
      ],
    });

    const res = await request(app).get('/api/media/persons?unidentified=true&sort=count');

    expect(res.status).toBe(200);
    expect(res.body.persons.map((person) => person.id)).toEqual(['p1']);
    expect(res.body.total).toBe(1);
  });

  test('rejects an invalid unknown-people filter value', async () => {
    const res = await request(buildApp(jest.fn())).get('/api/media/persons?unidentified=yes');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/unidentified/);
  });

  test('filters reviewed unknown people and validates review updates', async () => {
    const persons = [
      { id: 'p1', name: 'Person 1', isUnidentified: true, qualityReviewedAt: null },
      { id: 'p2', name: 'Person 2', isUnidentified: true, qualityReviewedAt: 123 },
    ];
    const setPersonQualityReviewed = jest.fn((id, reviewed) => {
      const person = persons.find((item) => item.id === id);
      if (!person) return false;
      person.qualityReviewedAt = reviewed ? 456 : null;
      return true;
    });
    const app = buildApp(jest.fn(), { getPersons: () => persons, setPersonQualityReviewed });
    expect(
      (await request(app).get('/api/media/persons?unidentified=true&qualityReview=unreviewed')).body
        .total,
    ).toBe(1);
    expect(
      (await request(app).get('/api/media/persons?unidentified=true&qualityReview=reviewed')).body
        .persons[0].id,
    ).toBe('p2');
    expect((await request(app).get('/api/media/persons?qualityReview=bad')).status).toBe(400);
    expect(
      (await request(app).post('/api/media/persons/p1/quality-review').send({ reviewed: 'yes' }))
        .status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/media/persons/missing/quality-review')
          .send({ reviewed: true })
      ).status,
    ).toBe(404);
    expect(
      (await request(app).post('/api/media/persons/p1/quality-review').send({ reviewed: true }))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get('/api/media/persons?unidentified=true&qualityReview=unreviewed')).body
        .total,
    ).toBe(0);
  });
});

describe('saved collections routes', () => {
  test('lists, saves, edits, and deletes query-based collections', async () => {
    let collections = [];
    const app = buildApp(jest.fn(), {
      getSavedCollections: () => collections,
      saveCollection: (name, filters) => {
        const collection = { id: 'collection_1', name, filters };
        collections = [...collections, collection];
        return collection;
      },
      updateSavedCollection: (id, name, filters) => {
        const collection = collections.find((item) => item.id === id);
        if (!collection) return false;
        Object.assign(collection, { name, filters });
        return collection;
      },
      deleteSavedCollection: (id) => {
        const before = collections.length;
        collections = collections.filter((collection) => collection.id !== id);
        return collections.length !== before;
      },
    });

    expect((await request(app).get('/api/media/collections')).body.collections).toEqual([]);
    const created = await request(app)
      .post('/api/media/collections')
      .send({
        name: 'Recent trips',
        filters: { search: 'coast', tag: '#travel', coverage: 'faces', sort: 'date-desc' },
      });
    expect(created.status).toBe(201);
    expect(created.body.collection.name).toBe('Recent trips');
    expect((await request(app).get('/api/media/collections')).body.collections).toHaveLength(1);
    const edited = await request(app)
      .put('/api/media/collections/collection_1')
      .send({ name: 'Recent videos', filters: { type: 'video' } });
    expect(edited.body.collection).toMatchObject({
      name: 'Recent videos',
      filters: { type: 'video' },
    });
    expect(
      (await request(app).put('/api/media/collections/missing').send({ name: 'X' })).status,
    ).toBe(404);
    expect((await request(app).delete('/api/media/collections/collection_1')).body).toEqual({
      ok: true,
    });
  });

  test('counts current media using the same saved filters as Library', async () => {
    const mediaDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-albums-'));
    try {
      const app = buildApp(jest.fn(), {
        mediaDataDir,
        scanMediaDir: (dir, base, out) => {
          out.push({ url: '/media-files/coast.jpg', type: 'image', description: '#travel' });
          out.push({ url: '/media-files/other.mp4', type: 'video', description: '#travel' });
        },
        getSavedCollections: () => [
          {
            id: 'travel-photos',
            name: 'Travel photos',
            filters: { tag: '#travel', type: 'image', vault: 'unvaulted' },
          },
        ],
      });
      const res = await request(app).get('/api/media/collections?withCounts=1');
      expect(res.status).toBe(200);
      expect(res.body.counts).toEqual({ 'travel-photos': 1 });
      expect(res.body.recentOrders).toEqual({ 'travel-photos': 0 });
    } finally {
      fs.rmSync(mediaDataDir, { recursive: true, force: true });
    }
  });

  test('applies album membership before refinements, counts and pagination', async () => {
    const mediaDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-album-browse-'));
    const vaultStore = require('../lib/vaultStore');
    const decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((file) => (file.url.endsWith('vault.jpg') ? { ...file, vaultId: 'v1' } : file)),
      );
    const base = { tag: '#travel', type: 'image', search: 'coast' };
    const appFor = (vaultConfigured) =>
      buildApp(jest.fn(), {
        mediaDataDir,
        vaultConfigured,
        scanMediaDir: (_dir, _base, files) => {
          files.push(
            { url: '/media-files/a.jpg', type: 'image', description: 'coast #travel #beach' },
            { url: '/media-files/b.jpg', type: 'image', description: 'coast #travel' },
            { url: '/media-files/c.jpg', type: 'image', description: 'city #travel #beach' },
            { url: '/media-files/d.mp4', type: 'video', description: 'coast #travel #beach' },
            { url: '/media-files/e.jpg', type: 'image', description: 'coast #beach' },
            { url: '/media-files/vault.jpg', type: 'image', description: 'coast #travel #beach' },
          );
        },
        getSavedCollections: () => [
          { id: 'library', filters: { ...base, vault: 'unvaulted' } },
          { id: 'vault', filters: { ...base, vault: 'vaulted' } },
          { id: 'mixed', filters: base },
        ],
      });
    const list = (app, query) => request(app).get('/api/media/media-list?' + query);
    const names = (response) => response.body.files.map(({ url }) => url.split('/').pop());
    try {
      const unlocked = appFor(false);
      const locked = appFor(true);
      const library = await list(unlocked, 'collection=library&limit=1&offset=1&sort=name');
      expect(library.status).toBe(200);
      expect(library.body.total).toBe(2);
      expect(names(library)).toEqual(['b.jpg']);
      expect(names(await list(unlocked, 'collection=vault'))).toEqual(['vault.jpg']);
      expect(names(await list(unlocked, 'collection=mixed&tag=%23beach&sort=name'))).toEqual([
        'a.jpg',
        'vault.jpg',
      ]);
      expect(names(await list(unlocked, 'collection=mixed&type=video'))).toEqual([]);
      expect(names(await list(unlocked, 'collection=mixed&search=city'))).toEqual([]);
      expect(names(await list(locked, 'collection=mixed&tag=%23beach'))).toEqual(['a.jpg']);
      expect((await list(locked, 'collection=vault')).status).toBe(403);
      expect((await list(locked, 'collection=missing')).status).toBe(404);
      const tagged = await list(locked, 'albumTag=%23travel&tag=%23beach&sort=name');
      expect(names(tagged)).toEqual(['a.jpg', 'c.jpg', 'd.mp4']);
      expect(tagged.body.typeCounts).toEqual({ image: 2, video: 1 });
      expect(tagged.body.vaultCounts.vaulted).toBe(0);
    } finally {
      decorate.mockRestore();
      fs.rmSync(mediaDataDir, { recursive: true, force: true });
    }
  });

  test('counts albums with a size as the Library filters it', async () => {
    const mediaDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-albums-'));
    const MB = 1024 * 1024;
    const album = (id, sizes) => ({ id, name: id, filters: { vault: 'unvaulted', ...sizes } });
    try {
      const app = buildApp(jest.fn(), {
        mediaDataDir,
        scanMediaDir: (dir, base, out) => {
          for (const [name, size] of [
            ['small', MB],
            ['ten', 10 * MB],
            ['big', 60 * MB],
            ['unknown', undefined],
          ])
            out.push({ url: `/media-files/${name}.mp4`, type: 'video', size });
        },
        getSavedCollections: () => [
          album('all', {}),
          album('above', { minMb: 10 }),
          album('below', { maxMb: 10 }),
          album('between', { minMb: 0.5, maxMb: 50 }),
        ],
      });
      const { counts, sizes } = (await request(app).get('/api/media/collections?withCounts=1'))
        .body;
      expect(counts).toEqual({ all: 4, above: 2, below: 1, between: 2 });
      expect(sizes).toEqual({ all: 71 * MB, above: 70 * MB, below: MB, between: 11 * MB });
      const list = async (query) =>
        (await request(app).get(`/api/media/media-list?vault=unvaulted&${query}`)).body.total;
      expect(await list(`minSize=${10 * MB}`)).toBe(counts.above);
      expect(await list(`maxSize=${10 * MB}`)).toBe(counts.below);
      expect(await list(`minSize=${MB / 2}&maxSize=${50 * MB}`)).toBe(counts.between);
    } finally {
      fs.rmSync(mediaDataDir, { recursive: true, force: true });
    }
  });
});

// Favorites routes
describe('GET /favorites returns favorite media URLs', () => {
  test('returns empty favorites by default', async () => {
    const getFavorites = jest.fn(() => []);
    const app = express();
    app.use(express.json());
    app.use(
      '/api/media',
      createFaceRoutes({
        mediaDataDir: '/media',
        scanMediaDir: () => {},
        mediaExts: new Map([['.jpg', 'image']]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        getPersonWithFaces: () => null,
        rejectFace: () => true,
        reassignFace: () => true,
        unpinFace: () => true,
        setFaceCover: () => ({ ok: true, cover: true }),
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites,
        toggleFavorite: () => true,
        isFavorite: () => false,
        getFavoriteMedia: () => [],
      }),
    );
    const res = await request(app).get('/api/media/favorites');
    expect(res.status).toBe(200);
    expect(res.body.favorites).toEqual([]);
  });

  test('returns favorites from getFavorites', async () => {
    const getFavorites = jest.fn(() => ['/media-files/photo.jpg', '/media-files/video.mp4']);
    const app = express();
    app.use(express.json());
    app.use(
      '/api/media',
      createFaceRoutes({
        mediaDataDir: '/media',
        scanMediaDir: () => {},
        mediaExts: new Map([['.jpg', 'image']]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        getPersonWithFaces: () => null,
        rejectFace: () => true,
        reassignFace: () => true,
        unpinFace: () => true,
        setFaceCover: () => ({ ok: true, cover: true }),
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites,
        toggleFavorite: () => true,
        isFavorite: () => false,
        getFavoriteMedia: () => [],
      }),
    );
    const res = await request(app).get('/api/media/favorites');
    expect(res.status).toBe(200);
    expect(res.body.favorites).toEqual(['/media-files/photo.jpg', '/media-files/video.mp4']);
  });
});

describe('POST /favorites toggles favorite status', () => {
  test('toggles a URL to favorited', async () => {
    const toggleFavorite = jest.fn(() => true);
    const getFavorites = jest.fn(() => []);
    const app = express();
    app.use(express.json());
    app.use(
      '/api/media',
      createFaceRoutes({
        mediaDataDir: '/media',
        scanMediaDir: () => {},
        mediaExts: new Map([['.jpg', 'image']]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        getPersonWithFaces: () => null,
        rejectFace: () => true,
        reassignFace: () => true,
        unpinFace: () => true,
        setFaceCover: () => ({ ok: true, cover: true }),
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites,
        toggleFavorite,
      }),
    );
    const res = await request(app)
      .post('/api/media/favorites')
      .send({ url: '/media-files/photo.jpg' });
    expect(res.status).toBe(200);
    expect(res.body.favorited).toBe(true);
    expect(toggleFavorite).toHaveBeenCalledWith('/media-files/photo.jpg');
  });

  test('returns 400 when url is missing', async () => {
    const toggleFavorite = jest.fn();
    const app = buildApp(jest.fn(), { toggleFavorite });
    const res = await request(app).post('/api/media/favorites').send({});
    expect(res.status).toBe(400);
    expect(toggleFavorite).not.toHaveBeenCalled();
  });

  // toggleFavorite() returns null (not false) for a url normalizeMediaUrl
  // rejects — false means a valid url was just unfavorited, a genuinely
  // different outcome from "this input was garbage". Conflating the two
  // used to report bad input as a successful removal.
  test('returns 400 when toggleFavorite rejects the url as invalid', async () => {
    const toggleFavorite = jest.fn(() => null);
    const app = buildApp(jest.fn(), { toggleFavorite });
    const res = await request(app).post('/api/media/favorites').send({ url: 'not-a-media-url' });
    expect(res.status).toBe(400);
    expect(toggleFavorite).toHaveBeenCalledWith('not-a-media-url');
  });
});

describe('GET /favorites/media returns favorite media', () => {
  test('returns empty when no favorites', async () => {
    const getFavorites = jest.fn(() => []);
    const app = buildApp(jest.fn(), { getFavorites });
    const res = await request(app).get('/api/media/favorites/media');
    expect(res.status).toBe(200);
    expect(res.body.media).toEqual([]);
    expect(getFavorites).toHaveBeenCalled();
  });

  test('gives the size of each file, and none for a missing one', async () => {
    const mediaDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-favorites-'));
    try {
      fs.writeFileSync(path.join(mediaDataDir, 'a.jpg'), 'twelve bytes');
      const getFavorites = () => ['/media-files/a.jpg', '/media-files/gone.jpg'];
      const app = buildApp(jest.fn(), { mediaDataDir, getFavorites });
      const { media } = (await request(app).get('/api/media/favorites/media')).body;
      expect(media.map(({ size }) => size)).toEqual([12, undefined]);
    } finally {
      fs.rmSync(mediaDataDir, { recursive: true, force: true });
    }
  });
});

// Each POST /index-faces enqueues a full scanMediaDir() snapshot. Two clicks
// landing while buildIndex is still busy used to pile up duplicate entries
// for the same file — buildIndex() doesn't dedupe its input, so the same
// file would get detected twice in one run.
describe('POST /index-faces coalesces repeated scans of the same file', () => {
  test('two scans queued back to back only index the file once', async () => {
    const facesBuildIndex = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, busy: true })
      .mockResolvedValueOnce({
        ok: true,
        indexed: 1,
        skipped: [],
        retryable: false,
      });

    const app = buildApp(facesBuildIndex);

    await request(app).post('/api/media/index-faces');
    await request(app).post('/api/media/index-faces');

    await new Promise((resolve) => setTimeout(resolve, 1100));

    expect(facesBuildIndex).toHaveBeenCalledTimes(2);
    for (const call of facesBuildIndex.mock.calls) {
      expect(call[0]).toEqual([{ url: '/media-files/a.jpg', type: 'image' }]);
    }
  });
});

// Favorites callbacks are optional — a host app that doesn't wire favorite
// support shouldn't be forced to stub out no-op functions just to mount
// this router, and the routes that need one must not exist at all rather
// than 500ing on a missing callback.
describe("favorites routes are omitted when their callbacks aren't supplied", () => {
  test('GET/POST /favorites and GET /favorites/media all 404', async () => {
    const app = buildApp(jest.fn(), {
      getFavorites: undefined,
      toggleFavorite: undefined,
    });

    expect((await request(app).get('/api/media/favorites')).status).toBe(404);
    expect(
      (await request(app).post('/api/media/favorites').send({ url: '/media-files/a.jpg' })).status,
    ).toBe(404);
    expect((await request(app).get('/api/media/favorites/media')).status).toBe(404);
  });
});

describe('GET /api/media/duplicate-persons', () => {
  test('returns suggestions from getDuplicatePersonSuggestions', async () => {
    const getDuplicatePersonSuggestions = jest.fn(() => ({
      suggestions: [
        {
          personA: { id: 'p1', name: 'Alice', faceUrl: null, faceCount: 3 },
          personB: { id: 'p2', name: '@alice_alt', faceUrl: null, faceCount: 2 },
          distance: 0.1,
          confidence: 0.95,
        },
      ],
      capped: false,
    }));
    const app = buildApp(jest.fn(), { getDuplicatePersonSuggestions });

    const res = await request(app).get('/api/media/duplicate-persons');

    expect(res.status).toBe(200);
    expect(res.body.capped).toBe(false);
    expect(res.body.suggestions).toHaveLength(1);
    expect(res.body.suggestions[0]).toMatchObject({
      personA: { id: 'p1', name: 'Alice' },
      personB: { id: 'p2', name: '@alice_alt' },
    });
    expect(getDuplicatePersonSuggestions).toHaveBeenCalledTimes(1);
  });

  test('says which people are hidden, so they cannot crowd out visible matches', async () => {
    const { createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes');
    const vaultStore = require('../lib/vaultStore');
    const listPeople = jest
      .spyOn(vaultStore, 'listPeople')
      .mockReturnValue([{ id: 'vaulted', name: 'V' }]);
    const getDuplicatePersonSuggestions = jest.fn(() => ({ suggestions: [], capped: false }));
    try {
      const app = buildApp(jest.fn(), { getDuplicatePersonSuggestions }, freshFaceRoutes);
      await request(app).get('/api/media/duplicate-persons');
      const [{ hidden }] = getDuplicatePersonSuggestions.mock.calls[0];
      expect([...hidden]).toEqual(['vaulted']);
    } finally {
      listPeople.mockRestore();
    }
  });

  test('500s if getDuplicatePersonSuggestions throws', async () => {
    const app = buildApp(jest.fn(), {
      getDuplicatePersonSuggestions: () => {
        throw new Error('index unreadable');
      },
    });

    const res = await request(app).get('/api/media/duplicate-persons');
    expect(res.status).toBe(500);
  });
});

describe('GET /api/media/media-list ?person= filter', () => {
  test('returns 200 (not 500) for a malformed percent-encoded URL in the index', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-person-filter-'));
    const getMediaForPerson = jest.fn(() => ({
      id: 'p1',
      name: 'Alice',
      mediaUrls: ['/media-files/a%ZZphoto.jpg'],
    }));

    const { createFaceRoutes } = require('../lib/faceRoutes');
    const app = express();
    app.use(express.json());
    app.use(
      '/api/media',
      createFaceRoutes({
        mediaDataDir: tmpDir,
        scanMediaDir: (dir, base, out) => {
          out.push({ url: '/media-files/a.jpg', type: 'image' });
        },
        mediaExts: new Map([['.jpg', 'image']]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        getPersonWithFaces: () => null,
        rejectFace: () => true,
        reassignFace: () => true,
        unpinFace: () => true,
        setFaceCover: () => ({ ok: true, cover: true }),
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites: () => [],
        toggleFavorite: () => true,
        getMediaForPerson,
      }),
    );

    const res = await request(app).get('/api/media/media-list?person=p1');
    expect(res.status).toBe(200);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe('media sorting', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-sort-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function sortedApp() {
    return buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/b.jpg', type: 'image', createdAt: 200 });
        out.push({ url: '/media-files/a.jpg', type: 'image', createdAt: 100 });
      },
      getPersonWithFaces: () => ({
        id: 'p1',
        name: 'Alice',
        mediaUrls: ['/media-files/b.jpg', '/media-files/a.jpg'],
        faces: [],
      }),
    });
  }

  test('gallery months span filtered pages in local time and sort order', async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) =>
        out.push(
          { url: 'a', type: 'image', createdAt: 1740787200 },
          { url: 'b', type: 'video', createdAt: 1739620800 },
          { url: 'c', type: 'image', createdAt: 1738368000 },
          { url: 'd', type: 'image', createdAt: 1738281600 },
        ),
    });
    const path = '/api/media/media-list?gallery=1&type=image&limit=1&timeZone=America/Los_Angeles';
    const { body } = await request(app).get(path);
    expect(body.months).toEqual([
      { offset: 0, createdAt: 1740787200 },
      { offset: 1, createdAt: 1738368000 },
    ]);
    expect((await request(app).get(path + '&sort=date-asc')).body.months).toEqual([
      { offset: 0, createdAt: 1738281600 },
      { offset: 2, createdAt: 1740787200 },
    ]);
    expect((await request(app).get(path + '&sort=name')).body.months).toBeUndefined();
    expect((await request(app).get(path + '&offset=1')).body.files[0].url).toBe('c');
    expect(
      (await request(app).get('/api/media/media-list?gallery=1&timeZone=invalid')).status,
    ).toBe(400);
  });

  test('gallery day counts cover every filtered page in local time', async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) =>
        out.push(
          // Either side of midnight UTC, but one evening in Los Angeles.
          { url: 'a', type: 'image', createdAt: 1740787200 },
          { url: 'b', type: 'image', createdAt: 1740787199 },
          { url: 'c', type: 'video', createdAt: 1740787198 },
          { url: 'd', type: 'image', createdAt: 1738281600 },
          { url: 'e', type: 'image', createdAt: null },
        ),
    });
    const path = '/api/media/media-list?gallery=1&type=image&limit=1';
    const dayCounts = async (query) => (await request(app).get(path + query)).body.dayCounts;
    expect(await dayCounts('&timeZone=America/Los_Angeles')).toEqual({
      '2025-2-28': 2,
      '2025-1-30': 1,
    });
    expect(await dayCounts('&timeZone=UTC')).toEqual({
      '2025-3-1': 1,
      '2025-2-28': 1,
      '2025-1-31': 1,
    });
    expect(await dayCounts('')).toBeUndefined();
  });

  test('gallery day returns every file of one local day, after the other filters', async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) =>
        out.push(
          // Either side of midnight UTC, but one evening in Los Angeles.
          { url: 'a', type: 'image', createdAt: 1740787200 },
          { url: 'b', type: 'image', createdAt: 1740787199 },
          { url: 'c', type: 'video', createdAt: 1740787198 },
          { url: 'd', type: 'image', createdAt: 1738281600 },
          { url: 'e', type: 'image', createdAt: null },
        ),
    });
    const list = (query) => request(app).get('/api/media/media-list?gallery=1' + query);
    const urls = async (query) => (await list(query)).body.files.map(({ url }) => url);
    const day = '&day=2025-2-28';
    expect(await urls(day + '&timeZone=America/Los_Angeles')).toEqual(['a', 'b', 'c']);
    expect(await urls(day + '&timeZone=America/Los_Angeles&type=image')).toEqual(['a', 'b']);
    expect(await urls(day + '&timeZone=UTC')).toEqual(['b', 'c']);
    const paged = await list(day + '&timeZone=America/Los_Angeles&limit=1&offset=2');
    expect(paged.body.files.map(({ url }) => url)).toEqual(['c']);
    expect(paged.body.total).toBe(3);
    for (const query of [day, day + '&timeZone=invalid']) {
      expect((await list(query)).status).toBe(400);
    }
    for (const bad of ['soon', '2025-02-28', '2025-13-1', '2025-2-30', '2025-2-28-1']) {
      expect((await list(`&timeZone=UTC&day=${bad}`)).status).toBe(400);
    }
  });

  test('recently added goes by arrival, also for months, days and one day', async () => {
    const day = 86400;
    const file = (url, createdAt, arrivedAt) => ({
      url,
      type: 'image',
      createdAt,
      ...(arrivedAt !== undefined && { provenance: { arrivedAt } }),
    });
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) =>
        out.push(
          file('new', 90 * day, 100 * day),
          file('unknown', 80 * day),
          file('old', 2 * day, 101 * day),
          file('null', 1 * day, null),
          file('oldest', 1 * day, 140 * day),
        ),
    });
    const list = async (query) =>
      (await request(app).get('/api/media/media-list?gallery=1&timeZone=UTC' + query)).body;
    const added = await list('&sort=added');
    // Files that arrived at an unknown time go last, newest post first.
    expect(added.files.map(({ url }) => url)).toEqual(['oldest', 'old', 'new', 'unknown', 'null']);
    expect(added.dayCounts).toEqual({ '1970-5-21': 1, '1970-4-12': 1, '1970-4-11': 1 });
    expect(added.months).toEqual([
      { createdAt: 140 * day, offset: 0 },
      { createdAt: 101 * day, offset: 1 },
    ]);
    const urls = async (query) => (await list(query)).files.map(({ url }) => url);
    expect(await urls('&sort=added&day=1970-4-12')).toEqual(['old']);
    // The same day by post date holds something else.
    expect(await urls('&day=1970-4-1')).toEqual(['new']);
    expect(await urls('&sort=added&day=1970-4-1')).toEqual([]);
  });

  test('gallery people and favorites narrow the full Library before paging', async () => {
    const url = '/media-files/a.jpg';
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) =>
        out.push(
          { url: '/media-files/b.jpg', type: 'image', createdAt: 200 },
          { url, type: 'image', createdAt: 100 },
        ),
      getPersons: () => [
        { id: 'p1', name: 'Alice', mediaUrls: [url], faceUrl: '/api/media/face/p1.jpg' },
      ],
      getFavorites: () => [url],
    });
    for (const filter of ['person=p1', 'favoritesOnly=true']) {
      const { body } = await request(app).get('/api/media/media-list?gallery=1&limit=1&' + filter);
      expect(body.total).toBe(1);
      expect(body.files[0]).toMatchObject({
        url,
        people: [{ id: 'p1', name: 'Alice', faceUrl: '/api/media/face/p1.jpg' }],
      });
    }
    expect(
      (await request(app).get('/api/media/media-list?gallery=1&person=missing')).body.total,
    ).toBe(0);
    expect((await request(app).get('/api/media/media-list')).body.files[1].people).toBeUndefined();
  });

  test('gallery filter by several people keeps the files that show all of them', async () => {
    const day = 86400;
    const files = ['both', 'amy', 'bob', 'three'].map((name, i) => ({
      url: `/media-files/${name}.jpg`,
      type: 'image',
      createdAt: (10 - i) * day,
    }));
    const [both, amy, bob, three] = files.map(({ url }) => url);
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => out.push(...files.map((item) => ({ ...item }))),
      getPersons: () => [
        { id: 'p1', name: '@amy', mediaUrls: [both, amy, three] },
        { id: 'p2', name: '@bob', mediaUrls: [both, bob, three] },
        { id: 'p3', name: '@cat', mediaUrls: [three] },
      ],
    });
    const list = async (query) =>
      (await request(app).get('/api/media/media-list?gallery=1' + query)).body;
    const urls = async (query) => (await list(query)).files.map(({ url }) => url);
    expect(await urls('&person=p1')).toEqual([both, amy, three]);
    expect(await urls('&person=p1&person=p2')).toEqual([both, three]);
    expect(await urls('&person=p2&person=%40amy&person=p3')).toEqual([three]);
    // Someone unknown is in no file, rather than being ignored.
    expect(await urls('&person=p1&person=gone')).toEqual([]);
    // Counts, months and days are about what is left, not about one page.
    const page = await list('&person=p1&person=p2&limit=1&timeZone=UTC');
    expect(page.files).toHaveLength(1);
    expect(page).toMatchObject({
      total: 2,
      typeCounts: { image: 2, video: 0 },
      months: [{ createdAt: 10 * day, offset: 0 }],
      dayCounts: { '1970-1-11': 1, '1970-1-8': 1 },
    });
  });

  test('gallery favorites sort by person and filter by source or a name in an old link', async () => {
    const file = (name, handle, sourceUrl) => ({
      url: `/media-files/${name}.jpg`,
      type: 'image',
      createdAt: 100,
      sourceUrl,
      ...(handle && { author: { handle } }),
    });
    const files = [
      file('z', '@zed', 'https://www.tiktok.com/@zed/photo/1'),
      file('up', null, null),
      file('a', '@amy', 'https://vm.tiktok.com/x'),
      file('other', '@other', 'https://example.com/1'),
    ];
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => out.push(...files.map((item) => ({ ...item }))),
      getPersons: () => [{ id: 'p1', name: '@amy', mediaUrls: [files[2].url] }],
      getFavorites: () => files.slice(0, 3).map(({ url }) => url),
    });
    const list = async (query) =>
      (await request(app).get('/api/media/media-list?gallery=1&favoritesOnly=true' + query)).body;
    const urls = (body) => body.files.map(({ url }) => url);
    const byPerson = await list('&sort=person');
    expect(urls(byPerson)).toEqual([files[2].url, files[0].url, files[1].url]);
    expect(byPerson.sources).toEqual(['TikTok', 'Uploaded']);
    const uploaded = await list('&source=Uploaded');
    expect(urls(uploaded)).toEqual([files[1].url]);
    expect(uploaded.total).toBe(1);
    // The other choices stay on offer while one is picked.
    expect(uploaded.sources).toEqual(['TikTok', 'Uploaded']);
    expect(urls(await list('&person=%40amy'))).toEqual([files[2].url]);
    expect((await request(app).get('/api/media/media-list?gallery=1')).body.sources).toBe(
      undefined,
    );
    expect(
      (
        await request(app).get(
          '/api/media/media-list?gallery=1&favoritesOnly=true&source=a&source=b',
        )
      ).status,
    ).toBe(400);
  });

  test('only the unlocked Vault gallery names people kept in the Vault', async () => {
    const { createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes');
    const vaultStore = require('../lib/vaultStore');
    const url = '/media-files/a.jpg';
    const spies = [
      jest
        .spyOn(vaultStore, 'decorate')
        .mockImplementation((files) => files.map((item) => ({ ...item, vaultId: 'v1' }))),
      jest.spyOn(vaultStore, 'listPeople').mockReturnValue([{ id: 'p1' }]),
      jest.spyOn(vaultStore, 'list').mockReturnValue([{ storageName: 'a.jpg' }]),
    ];
    const app = (locked) =>
      buildApp(
        jest.fn(),
        {
          mediaDataDir: tmpDir,
          scanMediaDir: (dir, base, out) => out.push({ url, type: 'image', createdAt: 100 }),
          getPersons: () => [
            { id: 'p1', name: 'Alice', mediaUrls: [url], faceUrl: '/face/p1.jpg' },
          ],
          getFavorites: () => [url],
          vaultConfigured: locked,
          vaultSessionSecret: 'test-secret',
        },
        freshFaceRoutes,
      );
    const get = (query, locked = false) =>
      request(app(locked)).get('/api/media/media-list?gallery=1' + query);
    try {
      const vault = (await get('&vault=vaulted&person=p1')).body;
      expect(vault.total).toBe(1);
      expect(vault.files[0].people).toEqual([{ id: 'p1', name: 'Alice', faceUrl: '/face/p1.jpg' }]);
      expect((await get('&favoritesOnly=true')).body.files[0].people).toEqual([]);
      expect((await get('&vault=vaulted', true)).status).toBe(403);
      // Nor can naming them beside someone else reach their files.
      expect((await get('&person=p1&person=p1', true)).body).toMatchObject({ total: 0, files: [] });
      const locked = (await get('&favoritesOnly=true', true)).body;
      expect(locked.files).toEqual([]);
      expect(locked.sources).toEqual([]);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  test('sorts the paginated Library result before slicing', async () => {
    const res = await request(sortedApp()).get('/api/media/media-list?sort=name&limit=1');
    expect(res.status).toBe(200);
    expect(res.body.files.map((file) => file.url)).toEqual(['/media-files/a.jpg']);
    expect(res.body.total).toBe(2);
  });

  test('media-list timings are opt-in and preserve the response', async () => {
    const original = process.env.ROLLCALL_TIMING;
    const endpoint = '/api/media/media-list?limit=1';
    const app = sortedApp();
    try {
      delete process.env.ROLLCALL_TIMING;
      mergeLogger.info.mockClear();
      const baseline = await request(app).get(endpoint);
      expect(baseline.status).toBe(200);
      expect(baseline.headers['server-timing']).toBeUndefined();
      expect(mergeLogger.info).not.toHaveBeenCalled();

      process.env.ROLLCALL_TIMING = '1';
      const timed = await request(app).get(endpoint);
      expect(timed.status).toBe(baseline.status);
      expect(timed.body).toEqual(baseline.body);
      const [entry] = mergeLogger.info.mock.calls[0];
      expect(entry.startsWith('media-list timing ')).toBe(true);
      expect(JSON.parse(entry.slice('media-list timing '.length))).toMatchObject({
        scanMs: expect.any(Number),
        filterMs: expect.any(Number),
        responseMs: expect.any(Number),
        files: 2,
        offset: 0,
      });
    } finally {
      if (original === undefined) delete process.env.ROLLCALL_TIMING;
      else process.env.ROLLCALL_TIMING = original;
    }
  });

  test("reverses the scanner's newest-first order for oldest-first", async () => {
    const res = await request(sortedApp()).get('/api/media/media-list?sort=date-asc&limit=1');
    expect(res.status).toBe(200);
    expect(res.body.files.map((file) => file.url)).toEqual(['/media-files/a.jpg']);
  });

  test('sorts person media by filename', async () => {
    const res = await request(sortedApp()).get('/api/media/persons/p1?sort=name');
    expect(res.status).toBe(200);
    expect(res.body.files.map((file) => file.url)).toEqual([
      '/media-files/a.jpg',
      '/media-files/b.jpg',
    ]);
  });

  test('gives the size of each person file, and none for a missing one', async () => {
    fs.writeFileSync(path.join(tmpDir, 'with space.jpg'), 'twelve bytes');
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      getPersonWithFaces: () => ({
        id: 'p1',
        name: 'Alice',
        mediaUrls: ['/media-files/with%20space.jpg', '/media-files/gone.jpg'],
        faces: [],
      }),
    });
    const { files } = (await request(app).get('/api/media/persons/p1?sort=name')).body;
    expect(files.map(({ url, size }) => [url, size])).toEqual([
      ['/media-files/gone.jpg', undefined],
      ['/media-files/with%20space.jpg', 12],
    ]);
  });

  test('orders person media by post date, not mediaUrls order', async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      getPersonWithFaces: () => ({
        id: 'p1',
        name: 'Alice',
        mediaUrls: ['/media-files/mid.jpg', '/media-files/old.jpg', '/media-files/new.jpg'],
        faces: [],
      }),
    });
    const metaStore = require('../lib/mediaMeta');
    const spy = jest.spyOn(metaStore, 'getSharedMediaMeta').mockReturnValue({
      'mid.jpg': { createdAt: 200 },
      'old.jpg': { createdAt: 100 },
      'new.jpg': { createdAt: 300 },
    });
    try {
      const desc = await request(app).get('/api/media/persons/p1?sort=date-desc');
      expect(desc.body.files.map((file) => file.url)).toEqual([
        '/media-files/new.jpg',
        '/media-files/mid.jpg',
        '/media-files/old.jpg',
      ]);
      const asc = await request(app).get('/api/media/persons/p1?sort=date-asc');
      expect(asc.body.files.map((file) => file.url)).toEqual([
        '/media-files/old.jpg',
        '/media-files/mid.jpg',
        '/media-files/new.jpg',
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test('rejects unsupported sort values', async () => {
    const res = await request(sortedApp()).get('/api/media/media-list?sort=popular');
    expect(res.status).toBe(400);
  });
});

describe('GET /api/media/media-list ?search= matches metadata, not just filename', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-search-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("matches author name, handle, and caption when the filename doesn't", async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({
          url: '/media-files/7123.jpg',
          author: { name: 'Pacifica Mora', handle: '@pacifica_mora' },
        });
        out.push({
          url: '/media-files/7124.jpg',
          description: 'throwback with mora and the crew',
        });
        out.push({ url: '/media-files/7125.jpg' });
      },
    });

    const res = await request(app).get('/api/media/media-list?search=mora');
    expect(res.status).toBe(200);
    expect(res.body.files.map((f) => f.url).sort()).toEqual([
      '/media-files/7123.jpg',
      '/media-files/7124.jpg',
    ]);
  });
});

describe('GET /api/media/tags', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-tags-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('aggregates hashtags across all scanned media with per-tag counts', async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/a.jpg', description: 'fun day #beach #sun' });
        out.push({ url: '/media-files/b.jpg', description: '#beach vibes' });
        out.push({ url: '/media-files/c.jpg', description: 'no tags here' });
      },
    });

    const res = await request(app).get('/api/media/tags');
    expect(res.status).toBe(200);
    expect(res.body.tags).toEqual([
      { tag: '#beach', count: 2, generic: false, coverUrl: '/media-files/a.jpg', recentOrder: 0 },
      { tag: '#sun', count: 1, generic: false, coverUrl: '/media-files/a.jpg', recentOrder: 0 },
    ]);
  });

  test('chooses a complete face over a clipped, higher-confidence face', async () => {
    const sharp = require('sharp');
    for (const name of ['clipped.jpg', 'complete.jpg']) {
      await sharp({ create: { width: 400, height: 600, channels: 3, background: '#aaa' } })
        .jpeg()
        .toFile(path.join(tmpDir, name));
    }
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/clipped.jpg', description: '#faces' });
        out.push({ url: '/media-files/complete.jpg', description: '#faces' });
      },
      getAlbumFaces: () => ({
        '/media-files/clipped.jpg': [{ x: 380, y: 100, w: 50, h: 50, score: 0.99 }],
        '/media-files/complete.jpg': [{ x: 150, y: 100, w: 80, h: 90, score: 0.8 }],
      }),
    });
    const result = await request(app).get('/api/media/tags');
    expect(result.body.tags[0]).toMatchObject({
      coverUrl: '/media-files/complete.jpg',
      coverSize: { width: 400, height: 600 },
    });
  });

  test('serves the indexed video frame and rejects arbitrary frame requests', async () => {
    const { execFileSync, spawnSync } = require('child_process');
    if (
      spawnSync('ffmpeg', ['-version']).status !== 0 ||
      spawnSync('ffprobe', ['-version']).status !== 0
    )
      return;
    const video = path.join(tmpDir, 'clip name.mp4');
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=400x600:r=1:d=1',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=400x600:r=1:d=1',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v',
      'mpeg4',
      video,
    ]);
    const url = '/media-files/clip%20name.mp4';
    const faces = { [url]: [{ x: 100, y: 120, w: 80, h: 90, score: 0.9, frameSec: 1 }] };
    const thumbs = path.join(tmpDir, '.thumbs');
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      mediaThumbsDir: thumbs,
      mediaExts: new Map([['.mp4', 'video']]),
      scanMediaDir: (dir, base, out) => out.push({ url, type: 'video', description: '#videoface' }),
      getAlbumFaces: () => faces,
    });
    const tags = await request(app).get('/api/media/tags');
    expect(tags.body.tags[0]).toMatchObject({
      coverUrl: url,
      coverFrame: 1,
      coverSize: { width: 400, height: 600 },
    });
    expect((await request(app).get('/api/media/thumb/clip%20name.mp4?full=1&frame=0')).status).toBe(
      400,
    );
    const frame = await request(app).get('/api/media/thumb/clip%20name.mp4?full=1&frame=1');
    expect(frame.status).toBe(302);
    const stats = await require('sharp')(
      path.join(thumbs, path.basename(frame.headers.location)),
    ).stats();
    expect(stats.channels[2].mean).toBeGreaterThan(stats.channels[0].mean);
  });

  test("serves a frame at a saved moment's start, but no other unindexed time (RC-76)", async () => {
    const { execFileSync, spawnSync } = require('child_process');
    if (
      spawnSync('ffmpeg', ['-version']).status !== 0 ||
      spawnSync('ffprobe', ['-version']).status !== 0
    )
      return;
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=green:s=320x240:r=10:d=3',
      '-c:v',
      'mpeg4',
      path.join(tmpDir, 'moment.mp4'),
    ]);
    const url = '/media-files/moment.mp4';
    const entriesForMedia = jest.fn((media) => (media === url ? [{ start: 1.5 }] : []));
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      mediaThumbsDir: path.join(tmpDir, '.thumbs'),
      mediaExts: new Map([['.mp4', 'video']]),
      scanMediaDir: (dir, base, out) => out.push({ url, type: 'video' }),
      getAlbumFaces: () => ({}),
      momentAlbums: { entriesForMedia, listAlbums: () => [] },
    });

    const moment = await request(app).get('/api/media/thumb/moment.mp4?full=1&frame=1.5');
    expect(moment.status).toBe(302);
    expect(moment.headers.location).toContain('/media-thumbs/');
    const other = await request(app).get('/api/media/thumb/moment.mp4?full=1&frame=2');
    expect(other.status).toBe(400);
    expect(other.body.error).toBe('frame is not indexed');
  });

  test('persists a valid custom cover and rejects media outside the album', async () => {
    const tag = '#coverregression';
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/a.jpg', description: tag });
        out.push({ url: '/media-files/b.jpg', description: tag });
        out.push({ url: '/media-files/c.jpg', description: '#other' });
      },
    });
    expect(
      (await request(app).put('/api/media/tags/cover').send({ tag, url: '/media-files/c.jpg' }))
        .status,
    ).toBe(400);
    expect(
      (await request(app).put('/api/media/tags/cover').send({ tag, url: '/media-files/b.jpg' }))
        .status,
    ).toBe(200);
    const result = await request(app).get('/api/media/tags');
    expect(result.body.tags.find((item) => item.tag === tag).coverUrl).toBe('/media-files/b.jpg');
    expect((await request(app).put('/api/media/tags/cover').send({ tag, url: null })).status).toBe(
      200,
    );
  });

  test('ignores a saved cover if the item later enters the Vault', async () => {
    let vaulted = false;
    const vaultStore = require('../lib/vaultStore');
    const decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((file) =>
          vaulted && file.url === '/media-files/secret.jpg' ? { ...file, vaultId: 'v1' } : file,
        ),
      );
    const tag = '#vaultcoverregression';
    try {
      const app = buildApp(jest.fn(), {
        mediaDataDir: tmpDir,
        scanMediaDir: (dir, base, out) => {
          out.push({ url: '/media-files/secret.jpg', description: tag });
          out.push({ url: '/media-files/public.jpg', description: tag });
        },
      });
      expect(
        (
          await request(app)
            .put('/api/media/tags/cover')
            .send({ tag, url: '/media-files/secret.jpg' })
        ).status,
      ).toBe(200);
      vaulted = true;
      const result = await request(app).get('/api/media/tags');
      expect(result.body.tags[0]).toMatchObject({ coverUrl: '/media-files/public.jpg', count: 1 });
      expect(
        (
          await request(app)
            .put('/api/media/tags/cover')
            .send({ tag, url: '/media-files/secret.jpg' })
        ).status,
      ).toBe(400);
      const album = await request(app).get('/api/media/tags?albumBrowse=1');
      expect(album.body.tags[0]).toMatchObject({ coverUrl: '/media-files/secret.jpg', count: 2 });
      expect((await request(app).get('/api/media/tags')).body.tags[0].count).toBe(1);
      await request(app).put('/api/media/tags/cover').send({ tag, url: null });
    } finally {
      decorate.mockRestore();
    }
  });

  test('reuses the tag list only while the files, the Vault and the database are unchanged', async () => {
    const vaultStore = require('../lib/vaultStore');
    const sqliteStore = require('../lib/sqliteStore');
    const vaulted = new Set();
    const decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((file) => (vaulted.has(file.url) ? { ...file, vaultId: 'v1' } : file)),
      );
    const files = [
      { url: '/media-files/a.jpg', type: 'image', size: 1, description: '#reuse' },
      { url: '/media-files/b.jpg', type: 'image', size: 2, description: '#reuse' },
    ];
    const getAlbumFaces = jest.fn(() => ({}));
    try {
      const app = buildApp(jest.fn(), {
        mediaDataDir: tmpDir,
        scanMediaDir: (dir, base, out) => out.push(...files.map((file) => ({ ...file }))),
        getAlbumFaces,
      });
      const list = async () => (await request(app).get('/api/media/tags')).body.tags;
      const first = await list();
      expect(first).toMatchObject([{ tag: '#reuse', count: 2 }]);
      expect(await list()).toEqual(first);
      expect(getAlbumFaces).toHaveBeenCalledTimes(1);

      // A file added outside Rollcall does not change the database.
      files.push({ url: '/media-files/c.jpg', type: 'image', size: 3, description: '#reuse' });
      expect(await list()).toMatchObject([{ count: 3 }]);
      files[2].description = '#other';
      expect(await list()).toMatchObject([
        { tag: '#reuse', count: 2 },
        { tag: '#other', count: 1 },
      ]);
      vaulted.add('/media-files/a.jpg');
      expect(await list()).toMatchObject([
        { tag: '#other', count: 1 },
        { tag: '#reuse', count: 1, coverUrl: '/media-files/b.jpg' },
      ]);
      expect(getAlbumFaces).toHaveBeenCalledTimes(4);

      const mixed = async () => (await request(app).get('/api/media/tags?albumBrowse=1')).body.tags;
      await mixed();
      await list();
      await mixed();
      expect(getAlbumFaces).toHaveBeenCalledTimes(5);

      sqliteStore.set('tag-list-reuse-test', 1);
      await list();
      expect(getAlbumFaces).toHaveBeenCalledTimes(6);

      const cover = async (url) =>
        request(app).put('/api/media/tags/cover?albumBrowse=1').send({ tag: '#reuse', url });
      expect((await cover('/media-files/b.jpg')).status).toBe(200);
      expect((await cover('/media-files/a.jpg')).status).toBe(200);
      expect((await mixed()).find((item) => item.tag === '#reuse').coverUrl).toBe(
        '/media-files/a.jpg',
      );
      expect(sqliteStore.get('album-covers', '#reuse')).toBe('/media-files/b.jpg');
      expect((await list()).find((item) => item.tag === '#reuse').coverUrl).toBe(
        '/media-files/b.jpg',
      );
      await cover(null);
    } finally {
      sqliteStore.remove('tag-list-reuse-test');
      decorate.mockRestore();
    }
  });

  test('leaves vaulted files out of counts and covers', async () => {
    const vaultStore = require('../lib/vaultStore');
    const decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((file) =>
          file.url === '/media-files/secret.jpg' ? { ...file, vaultId: 'v1' } : file,
        ),
      );
    try {
      const app = buildApp(jest.fn(), {
        mediaDataDir: tmpDir,
        scanMediaDir: (dir, base, out) => {
          out.push({ url: '/media-files/secret.jpg', description: '#beach #hidden' });
          out.push({ url: '/media-files/b.jpg', description: '#beach' });
        },
      });
      const res = await request(app).get('/api/media/tags');
      expect(res.status).toBe(200);
      expect(res.body.tags).toEqual([
        { tag: '#beach', count: 1, generic: false, coverUrl: '/media-files/b.jpg', recentOrder: 0 },
      ]);
    } finally {
      decorate.mockRestore();
    }
  });
});

describe('GET /api/media/media-list ?tag= filter', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-media-tag-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('filters to files whose caption contains the given hashtag', async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/a.jpg', description: '#beach day' });
        out.push({ url: '/media-files/b.jpg', description: 'no hashtags' });
      },
    });

    const res = await request(app).get('/api/media/media-list?tag=' + encodeURIComponent('#beach'));
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.files.map((f) => f.url)).toEqual(['/media-files/a.jpg']);
  });

  test('matches spelling variants merged into the same album', async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/a.jpg', description: '#fyppppp' });
        out.push({ url: '/media-files/b.jpg', description: '#fypシ' });
        out.push({ url: '/media-files/c.jpg', description: '#fy' });
      },
    });

    const res = await request(app).get('/api/media/media-list?tag=' + encodeURIComponent('#fyp'));
    expect(res.status).toBe(200);
    expect(res.body.files.map((f) => f.url).sort()).toEqual([
      '/media-files/a.jpg',
      '/media-files/b.jpg',
    ]);
  });

  test('400s when tag is repeated as an array', async () => {
    const app = buildApp(jest.fn(), { mediaDataDir: tmpDir });
    const res = await request(app).get('/api/media/media-list?tag=%23a&tag=%23b');
    expect(res.status).toBe(400);
  });
});

describe('GET /api/media/media-list ?coverage= filter', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-media-coverage-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function buildCoverageApp() {
    return buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/has-face.jpg' });
        out.push({ url: '/media-files/no-face.jpg' });
        out.push({ url: '/media-files/unscanned.jpg' });
      },
      getFaceCoverage: () => ({
        indexed: ['/media-files/has-face.jpg', '/media-files/no-face.jpg'],
        detected: ['/media-files/has-face.jpg'],
      }),
    });
  }

  test.each([
    ['faces', ['/media-files/has-face.jpg']],
    ['no-faces', ['/media-files/no-face.jpg']],
    ['unscanned', ['/media-files/unscanned.jpg']],
  ])('coverage=%s matches exactly the expected bucket', async (coverage, expected) => {
    const res = await request(buildCoverageApp()).get(`/api/media/media-list?coverage=${coverage}`);
    expect(res.status).toBe(200);
    expect(res.body.files.map((f) => f.url)).toEqual(expected);
  });

  test('400s on an unrecognized coverage value', async () => {
    const res = await request(buildCoverageApp()).get('/api/media/media-list?coverage=bogus');
    expect(res.status).toBe(400);
  });

  test('400s when coverage is repeated as an array', async () => {
    const res = await request(buildCoverageApp()).get(
      '/api/media/media-list?coverage=faces&coverage=no-faces',
    );
    expect(res.status).toBe(400);
  });
});

describe('GET /api/media/media-list ?type= filter', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-media-type-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function buildTypeApp() {
    return buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/photo1.jpg', type: 'image' });
        out.push({ url: '/media-files/photo2.jpg', type: 'image' });
        out.push({ url: '/media-files/clip.mp4', type: 'video' });
      },
    });
  }

  test.each([
    ['image', ['/media-files/photo1.jpg', '/media-files/photo2.jpg']],
    ['video', ['/media-files/clip.mp4']],
  ])('type=%s matches exactly the expected files', async (type, expected) => {
    const res = await request(buildTypeApp()).get(`/api/media/media-list?type=${type}`);
    expect(res.status).toBe(200);
    expect(res.body.files.map((f) => f.url)).toEqual(expected);
  });

  test('typeCounts reflects the full result set regardless of the active type filter', async () => {
    const res = await request(buildTypeApp()).get('/api/media/media-list?type=video');
    expect(res.status).toBe(200);
    expect(res.body.typeCounts).toEqual({ image: 2, video: 1 });
  });

  test('400s on an unrecognized type value', async () => {
    const res = await request(buildTypeApp()).get('/api/media/media-list?type=bogus');
    expect(res.status).toBe(400);
  });

  test('400s when type is repeated as an array', async () => {
    const res = await request(buildTypeApp()).get('/api/media/media-list?type=image&type=video');
    expect(res.status).toBe(400);
  });
});

describe('GET /api/media/media-list size, date and length ranges (RC-122)', () => {
  const MB = 1024 * 1024;
  const day = (iso) => Date.parse(iso) / 1000;
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-media-range-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function list(query) {
    const app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        const add = (name, type, size, createdAt, duration) =>
          out.push({ url: `/media-files/${name}`, type, size, createdAt, duration });
        add('new.mp4', 'video', 50 * MB, day('2026-12-20T12:00:00Z'), 60);
        add('exact.mp4', 'video', 10 * MB, day('2026-12-10T00:00:00Z'), 754.2);
        add('small.jpg', 'image', 1000, day('2026-12-01T00:00:00Z'));
        add('empty.jpg', 'image', 0, day('2026-11-01T00:00:00Z'));
        // A host app's scanner may report neither.
        add('unknown.mp4', 'video', undefined, undefined);
      },
    });
    const res = await request(app).get(`/api/media/media-list?${query}`);
    return { ...res, names: res.body.files?.map((file) => file.url.slice(13)) };
  }

  test('above and below a size split the files with nothing in both', async () => {
    const above = await list(`minSize=${10 * MB}`);
    expect(above.names).toEqual(['new.mp4', 'exact.mp4']);
    expect(above.body).toMatchObject({ total: 2, typeCounts: { image: 0, video: 2 } });
    expect((await list(`maxSize=${10 * MB}`)).names).toEqual(['small.jpg', 'empty.jpg']);
    expect((await list(`minSize=1&maxSize=${11 * MB}`)).names).toEqual(['exact.mp4', 'small.jpg']);
  });

  test('a date range includes its start, leaves out its end and skips undated files', async () => {
    const [from, to] = [day('2026-12-01T00:00:00Z'), day('2026-12-10T00:00:00Z')];
    expect((await list(`from=${from}&to=${to}`)).names).toEqual(['small.jpg']);
    expect((await list(`to=${from}`)).names).toEqual(['empty.jpg']);
  });

  test('ranges combine with each other and the other filters', async () => {
    const from = day('2026-12-01T00:00:00Z');
    expect((await list(`from=${from}&minSize=1&type=image&search=small`)).names).toEqual([
      'small.jpg',
    ]);
    expect((await list(`from=${from}&minSize=1&type=image&search=new`)).names).toEqual([]);
  });

  test('sorts by size, with files of unknown size last', async () => {
    expect((await list('sort=size-desc')).names).toEqual([
      'new.mp4',
      'exact.mp4',
      'small.jpg',
      'empty.jpg',
      'unknown.mp4',
    ]);
    expect((await list('sort=size-asc')).names).toEqual([
      'empty.jpg',
      'small.jpg',
      'exact.mp4',
      'new.mp4',
      'unknown.mp4',
    ]);
  });

  test('filters and sorts by length, leaving out photos and unknown lengths', async () => {
    expect((await list('minDuration=60')).names).toEqual(['new.mp4', 'exact.mp4']);
    expect((await list('maxDuration=754.2')).names).toEqual(['new.mp4']);
    expect((await list('minDuration=0')).names).toEqual(['new.mp4', 'exact.mp4']);
    expect((await list('sort=duration-desc&type=video')).names).toEqual([
      'exact.mp4',
      'new.mp4',
      'unknown.mp4',
    ]);
    expect((await list('sort=duration-asc&minDuration=1')).names).toEqual(['new.mp4', 'exact.mp4']);
  });

  test.each([
    'minDuration=1:30',
    'minSize=big',
    'maxSize=-1',
    'from=1&from=2',
    'to=NaN',
    'sort=size',
  ])('400s on %s', async (query) => {
    expect((await list(query)).status).toBe(400);
  });
});

describe('GET /api/media/media-faces', () => {
  test('timeline only includes timed detections for this file and visible people', async () => {
    const url = '/media-files/clip.mp4';
    const app = buildApp(jest.fn(), {
      getPersons: () => ['a', 'b'].map((id) => ({ id, mediaUrls: [url] })),
      getPersonWithFaces: (id) => ({
        faces: [
          {
            mediaUrl: url,
            frameSec: id === 'a' ? 4.5 : 0,
            cropUrl: '/api/media/face/' + id + '.jpg',
            qualityScore: 1,
          },
          { mediaUrl: url, frameSec: null },
          { mediaUrl: url, frameSec: -1 },
          { mediaUrl: '/media-files/other.mp4', frameSec: 1 },
        ],
      }),
    });
    const res = await request(app).get(
      '/api/media/media-faces?timeline=1&url=' + encodeURIComponent(url),
    );
    expect(res.body.detections).toEqual([
      { personId: 'b', frameSec: 0, cropUrl: '/api/media/face/b.jpg' },
      { personId: 'a', frameSec: 4.5, cropUrl: '/api/media/face/a.jpg' },
    ]);
  });

  test('locked timeline does not read protected detections', async () => {
    const vaultStore = require('../lib/vaultStore');
    const isVaulted = jest
      .spyOn(vaultStore, 'isVaulted')
      .mockImplementation((rel) => rel === 'secret.mp4');
    const getPersons = jest.fn(() => []);
    try {
      const app = buildApp(
        jest.fn(),
        { vaultConfigured: true, vaultSessionSecret: 'test-secret', getPersons },
        require('../lib/faceRoutes').createFaceRoutes,
      );
      const res = await request(app).get(
        '/api/media/media-faces?timeline=1&url=%2Fmedia-files%2Fsecret.mp4',
      );
      expect(res.status).toBe(403);
      expect(getPersons).not.toHaveBeenCalled();
    } finally {
      isVaulted.mockRestore();
    }
  });

  test('locked timeline hides Vault people on a file outside the Vault', async () => {
    const vaultStore = require('../lib/vaultStore');
    const url = '/media-files/clip.mp4';
    const isVaulted = jest.spyOn(vaultStore, 'isVaulted').mockReturnValue(false);
    const listPeople = jest
      .spyOn(vaultStore, 'listPeople')
      .mockReturnValue([{ id: 'secret', name: 'Secret' }]);
    try {
      const app = buildApp(
        jest.fn(),
        {
          vaultConfigured: true,
          vaultSessionSecret: 'test-secret',
          getPersons: () => ['open', 'secret'].map((id) => ({ id, mediaUrls: [url] })),
          getPersonWithFaces: (id) => ({
            faces: [{ mediaUrl: url, frameSec: 2, cropUrl: '/api/media/face/' + id + '.jpg' }],
          }),
        },
        require('../lib/faceRoutes').createFaceRoutes,
      );
      const res = await request(app).get(
        '/api/media/media-faces?timeline=1&url=' + encodeURIComponent(url),
      );
      expect(res.status).toBe(200);
      expect(res.body.persons.map(({ id }) => id)).toEqual(['open']);
      expect(res.body.detections).toEqual([
        { personId: 'open', frameSec: 2, cropUrl: '/api/media/face/open.jpg' },
      ]);
    } finally {
      isVaulted.mockRestore();
      listPeople.mockRestore();
    }
  });

  function buildFacesApp() {
    return buildApp(jest.fn(), {
      getPersons: () => [
        {
          id: 'p1',
          name: '@alice',
          faceUrl: '/faces/p1.jpg',
          mediaUrls: ['/media-files/shared.jpg', '/media-files/alice-only.jpg'],
        },
        {
          id: 'p2',
          name: '@bob',
          faceUrl: '/faces/p2.jpg',
          mediaUrls: ['/media-files/shared.jpg'],
        },
        {
          id: 'p3',
          name: '@carol',
          faceUrl: '/faces/p3.jpg',
          mediaUrls: ['/media-files/carol-only.jpg'],
        },
      ],
    });
  }

  test('returns every person whose mediaUrls include the given url', async () => {
    const res = await request(buildFacesApp()).get(
      '/api/media/media-faces?url=' + encodeURIComponent('/media-files/shared.jpg'),
    );
    expect(res.status).toBe(200);
    expect(res.body.persons).toEqual([
      { id: 'p1', name: '@alice', faceUrl: '/faces/p1.jpg' },
      { id: 'p2', name: '@bob', faceUrl: '/faces/p2.jpg' },
    ]);
  });

  test("returns an empty list for a url no person's faces are in", async () => {
    const res = await request(buildFacesApp()).get(
      '/api/media/media-faces?url=' + encodeURIComponent('/media-files/nobody.jpg'),
    );
    expect(res.status).toBe(200);
    expect(res.body.persons).toEqual([]);
  });

  test('400s when url is missing', async () => {
    const res = await request(buildFacesApp()).get('/api/media/media-faces');
    expect(res.status).toBe(400);
  });
});

describe('GET /api/media/storage-stats', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-storage-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('sums file sizes recursively across subdirectories', async () => {
    fs.writeFileSync(path.join(tmpDir, 'a.jpg'), Buffer.alloc(10));
    fs.mkdirSync(path.join(tmpDir, 'sub'));
    fs.writeFileSync(path.join(tmpDir, 'sub', 'b.mp4'), Buffer.alloc(25));

    const app = buildApp(jest.fn(), { mediaDataDir: tmpDir });
    const res = await request(app).get('/api/media/storage-stats');
    expect(res.status).toBe(200);
    expect(res.body.mediaBytes).toBe(35);
  });

  test('500s when mediaDataDir is unreadable', async () => {
    const app = buildApp(jest.fn(), {
      mediaDataDir: path.join(tmpDir, 'does-not-exist'),
    });
    const res = await request(app).get('/api/media/storage-stats');
    expect(res.status).toBe(500);
  });

  // A permissions failure on a nested subdirectory used to be swallowed by
  // the same catch that (correctly) skips a dir removed mid-walk (ENOENT),
  // so the response came back 200 with a total silently short by whatever
  // was under the unreadable subtree instead of the documented 500.
  test('500s (rather than under-counting) when a nested subdirectory is unreadable', async () => {
    fs.writeFileSync(path.join(tmpDir, 'a.jpg'), Buffer.alloc(10));
    const lockedDir = path.join(tmpDir, 'locked');
    fs.mkdirSync(lockedDir);
    fs.writeFileSync(path.join(lockedDir, 'b.mp4'), Buffer.alloc(25));

    // Inject a deterministic EACCES on the nested dir's own readdir call
    // rather than chmod(0o000) — chmod is a no-op against root's own
    // readdir, which would let this test pass under a root-run CI without
    // ever exercising the code path it's meant to cover.
    const realReaddirSync = fs.readdirSync;
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation((dir, ...rest) => {
      if (dir === lockedDir) {
        const err = new Error('EACCES: permission denied, scandir');
        err.code = 'EACCES';
        throw err;
      }
      return realReaddirSync(dir, ...rest);
    });
    try {
      const app = buildApp(jest.fn(), { mediaDataDir: tmpDir });
      const res = await request(app).get('/api/media/storage-stats');
      expect(res.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('GET /api/media/persons/:id ?tag= filter and aggregate tags', () => {
  function personApp(mediaUrls) {
    return buildApp(jest.fn(), {
      getPersonWithFaces: (id) =>
        id === 'p1' ? { id: 'p1', name: 'Alice', count: 2, mediaUrls, faces: [] } : null,
    });
  }

  test("tags field aggregates hashtags across all of the person's files, not just the loaded page", async () => {
    const app = personApp(['/media-files/a.jpg', '/media-files/b.jpg', '/media-files/c.jpg']);
    // scanMediaDir isn't consulted for /persons/:id — descriptions come
    // from mediaMeta, which buildApp doesn't stub. Confirm instead that
    // ?tag= narrows `files`/`total` and that unmatched tags 404-free empty
    // out the set, since there's no description source to assert counts
    // against without also stubbing lib/mediaMeta.
    const res = await request(app).get('/api/media/persons/p1?tag=%23nope');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
    expect(res.body.files).toEqual([]);
    expect(res.body.tags).toEqual([]);
  });

  test('400s when tag is repeated as an array', async () => {
    const app = personApp(['/media-files/a.jpg']);
    const res = await request(app).get('/api/media/persons/p1?tag=%23a&tag=%23b');
    expect(res.status).toBe(400);
  });

  test("includes the person's individual face crops via getPersonWithFaces", async () => {
    const app = buildApp(jest.fn(), {
      getPersonWithFaces: (id) => ({
        id,
        name: 'Alice',
        count: 1,
        mediaUrls: [],
        faces: [{ id: 'face1', cropUrl: '/api/media/face/face1.jpg' }],
      }),
    });
    const res = await request(app).get('/api/media/persons/p1');
    expect(res.status).toBe(200);
    expect(res.body.faces).toEqual([{ id: 'face1', cropUrl: '/api/media/face/face1.jpg' }]);
  });

  // The person page reads faces from its first page only, so later pages
  // leave the array out instead of resending it with every 200 files (RC-63).
  test('returns faces only with the first page', async () => {
    const app = buildApp(jest.fn(), {
      getPersonWithFaces: (id) => ({
        id,
        name: 'Alice',
        count: 1,
        mediaUrls: ['/media-files/a.jpg', '/media-files/b.jpg'],
        faces: [{ id: 'face1', cropUrl: '/api/media/face/face1.jpg' }],
      }),
    });
    const first = await request(app).get('/api/media/persons/p1?limit=1&offset=0');
    expect(first.status).toBe(200);
    expect(first.body.faces).toEqual([{ id: 'face1', cropUrl: '/api/media/face/face1.jpg' }]);
    const later = await request(app).get('/api/media/persons/p1?limit=1&offset=1');
    expect(later.status).toBe(200);
    expect(later.body).not.toHaveProperty('faces');
    expect(later.body).toMatchObject({ id: 'p1', count: 1, total: 2, offset: 1, limit: 1 });
    expect(later.body.files).toHaveLength(1);
  });

  // Each page re-reads the whole library's metadata; the person page now
  // requests its pages back to back, so it shares the RC-54 parsed copy.
  test('reads media metadata through the shared parsed copy', async () => {
    const metaStore = require('../lib/mediaMeta');
    const full = jest.spyOn(metaStore, 'getAllMediaMeta');
    const shared = jest.spyOn(metaStore, 'getSharedMediaMeta').mockReturnValue({
      'a.jpg': { description: 'hello #tag' },
    });
    try {
      const app = personApp(['/media-files/a.jpg']);
      const res = await request(app).get('/api/media/persons/p1');
      expect(res.status).toBe(200);
      expect(res.body.files[0].description).toBe('hello #tag');
      expect(shared).toHaveBeenCalled();
      expect(full).not.toHaveBeenCalled();
    } finally {
      full.mockRestore();
      shared.mockRestore();
    }
  });
});

describe('DELETE /api/media/faces/:id', () => {
  test('removes the face and returns success', async () => {
    const rejectFace = jest.fn(() => true);
    const app = buildApp(jest.fn(), { rejectFace });
    const res = await request(app).delete('/api/media/faces/face1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(rejectFace).toHaveBeenCalledWith('face1');
  });

  test('404s for an unknown face id', async () => {
    const app = buildApp(jest.fn(), { rejectFace: () => false });
    const res = await request(app).delete('/api/media/faces/nope');
    expect(res.status).toBe(404);
  });
});

describe('splitting a person', () => {
  const setup = (result = { ok: true, moved: 2, person: { id: 'new', name: 'Ann' } }) => {
    const deps = {
      getSplitSuggestions: jest.fn((id) => (id === 'p1' ? { looks: [] } : null)),
      keepFaces: jest.fn((id) => id === 'p1'),
      splitPerson: jest.fn(() => result),
      onInboxReviewed: jest.fn(),
    };
    return { ...deps, app: buildApp(jest.fn(), deps) };
  };
  const hiddenFile = expect.any(Function);

  test('moves the named faces to a new or an existing person', async () => {
    const { app, splitPerson, onInboxReviewed } = setup();
    const post = (body) => request(app).post('/api/media/persons/p1/split').send(body);
    const made = await post({ faceIds: ['a', 'b'], name: ' Ann ' });
    expect(made.status).toBe(201);
    expect(made.body).toEqual({ person: { id: 'new', name: 'Ann' }, moved: 2 });
    expect(splitPerson).toHaveBeenLastCalledWith('p1', ['a', 'b'], {
      name: 'Ann',
      targetId: undefined,
      hiddenFile,
    });
    expect((await post({ faceIds: ['a'], personId: 'p2' })).status).toBe(200);
    expect(splitPerson).toHaveBeenLastCalledWith('p1', ['a'], {
      name: '',
      targetId: 'p2',
      hiddenFile,
    });
    expect(onInboxReviewed).toHaveBeenCalledTimes(2);
  });

  test('passes on why a split was refused', async () => {
    const { app, onInboxReviewed } = setup({ ok: false, status: 409, error: 'changed' });
    const res = await request(app)
      .post('/api/media/persons/p1/split')
      .send({ faceIds: ['a'] });
    expect([res.status, res.body]).toEqual([409, { error: 'changed' }]);
    expect(onInboxReviewed).not.toHaveBeenCalled();
  });

  test('refuses requests without a list of faces, or with other values', async () => {
    const { app, splitPerson, keepFaces } = setup();
    for (const path of ['split', 'keep-faces'])
      for (const faceIds of [undefined, [], 'a', ['a', 1], ['']]) {
        const res = await request(app).post(`/api/media/persons/p1/${path}`).send({ faceIds });
        expect(res.status).toBe(400);
      }
    for (const body of [{ name: 5 }, { personId: 5 }]) {
      const res = await request(app)
        .post('/api/media/persons/p1/split')
        .send({ faceIds: ['a'], ...body });
      expect(res.status).toBe(400);
    }
    expect(splitPerson).not.toHaveBeenCalled();
    expect(keepFaces).not.toHaveBeenCalled();
  });

  test('lists suggestions, and records or takes back that faces belong', async () => {
    const { app, keepFaces } = setup();
    expect((await request(app).get('/api/media/persons/p1/split-suggestions')).body).toEqual({
      looks: [],
    });
    expect((await request(app).get('/api/media/persons/nope/split-suggestions')).status).toBe(404);
    const keep = (id, body) => request(app).post(`/api/media/persons/${id}/keep-faces`).send(body);
    expect((await keep('p1', { faceIds: ['a'] })).status).toBe(200);
    expect(keepFaces).toHaveBeenLastCalledWith('p1', ['a'], true, { hiddenFile });
    expect((await keep('p1', { faceIds: ['a'], keep: false })).status).toBe(200);
    expect(keepFaces).toHaveBeenLastCalledWith('p1', ['a'], false, { hiddenFile });
    expect((await keep('p1', { faceIds: ['a'], keep: 'no' })).status).toBe(400);
    expect((await keep('p2', { faceIds: ['a'] })).status).toBe(409);
  });
});

describe('PATCH /api/media/faces/:id', () => {
  test('reassigns the face to the given person', async () => {
    const reassignFace = jest.fn(() => true);
    const app = buildApp(jest.fn(), { reassignFace });
    const res = await request(app).patch('/api/media/faces/face1').send({ personId: 'personB' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(reassignFace).toHaveBeenCalledWith('face1', 'personB');
  });

  test("400s without a personId (and isn't treated as an unpin)", async () => {
    const reassignFace = jest.fn();
    const app = buildApp(jest.fn(), { reassignFace });
    const res = await request(app).patch('/api/media/faces/face1').send({});
    expect(res.status).toBe(400);
    expect(reassignFace).not.toHaveBeenCalled();
  });

  test("404s when the face or target person doesn't exist", async () => {
    const app = buildApp(jest.fn(), { reassignFace: () => false });
    const res = await request(app).patch('/api/media/faces/face1').send({ personId: 'nope' });
    expect(res.status).toBe(404);
  });

  test('unpin: true calls unpinFace instead of reassignFace, even if personId is also present', async () => {
    const unpinFace = jest.fn(() => true);
    const reassignFace = jest.fn();
    const app = buildApp(jest.fn(), { unpinFace, reassignFace });
    const res = await request(app)
      .patch('/api/media/faces/face1')
      .send({ unpin: true, personId: 'personB' });
    expect(res.status).toBe(200);
    expect(unpinFace).toHaveBeenCalledWith('face1');
    expect(reassignFace).not.toHaveBeenCalled();
  });

  test("404s for unpin: true on a face that was never pinned (or doesn't exist)", async () => {
    const app = buildApp(jest.fn(), { unpinFace: () => false });
    const res = await request(app).patch('/api/media/faces/face1').send({ unpin: true });
    expect(res.status).toBe(404);
  });

  test('setCover: true calls setFaceCover, not reassignFace, and returns its cover state', async () => {
    const setFaceCover = jest.fn(() => ({ ok: true, cover: true }));
    const reassignFace = jest.fn();
    const app = buildApp(jest.fn(), { setFaceCover, reassignFace });
    const res = await request(app)
      .patch('/api/media/faces/face1')
      .send({ setCover: true, personId: 'personB' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, cover: true });
    expect(setFaceCover).toHaveBeenCalledWith('face1');
    expect(reassignFace).not.toHaveBeenCalled();
  });

  test('404s for setCover: true on an unknown face', async () => {
    const app = buildApp(jest.fn(), { setFaceCover: () => ({ ok: false }) });
    const res = await request(app).patch('/api/media/faces/face1').send({ setCover: true });
    expect(res.status).toBe(404);
  });
});

// dedupScanner isn't an injectable dependency of createFaceRoutes (unlike
// scanMediaDir/getPersons/etc.) — it's required directly, same as
// mediaMeta.js — so this exercises the real module against real files.
// ROLLCALL_DATA_DIR must point at a temp dir (via jest.resetModules() + a fresh
// require) or dedupScanner's hash cache would otherwise land in this repo's
// own ./data directory.
describe('POST /api/media/duplicates/scan', () => {
  const sharp = require('sharp');
  let mediaDir;
  let dataDir;
  let origEnv;

  beforeEach(async () => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dup-route-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dup-route-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();

    await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 0, b: 0 } },
    })
      .jpeg()
      .toFile(path.join(mediaDir, 'a.jpg'));
    await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 0, b: 0 } },
    })
      .jpeg()
      .toFile(path.join(mediaDir, 'b.jpg'));
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  async function waitForDuplicateScan(app) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const status = await request(app).get('/api/media/duplicates/status');
      if (status.body.state !== 'running') return status;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('duplicate scan did not finish');
  }

  test('returns groups of visually-duplicate files found in mediaDataDir', async () => {
    const { createFaceRoutes } = require('../lib/faceRoutes');
    const app = express();
    app.use(express.json());
    app.use(
      '/api/media',
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: (dir, base, out) => {
          out.push({ url: '/media-files/a.jpg', type: 'image' });
          out.push({ url: '/media-files/b.jpg', type: 'image' });
        },
        mediaExts: new Map([['.jpg', 'image']]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        getPersonWithFaces: () => null,
        rejectFace: () => true,
        reassignFace: () => true,
        unpinFace: () => true,
        setFaceCover: () => ({ ok: true, cover: true }),
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites: () => [],
        toggleFavorite: () => true,
      }),
    );

    const started = await request(app).post('/api/media/duplicates/scan');
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({ state: 'running', total: 2 });

    const res = await waitForDuplicateScan(app);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'complete', total: 2, hashed: 2, skipped: 0 });
    expect(res.body.groups).toHaveLength(1);
    expect(res.body.groups[0].files.map((f) => f.url).sort()).toEqual([
      '/media-files/a.jpg',
      '/media-files/b.jpg',
    ]);
  }, 15_000);

  test('500s when mediaDataDir is unreadable', async () => {
    const { createFaceRoutes } = require('../lib/faceRoutes');
    const app = express();
    app.use(express.json());
    app.use(
      '/api/media',
      createFaceRoutes({
        mediaDataDir: path.join(mediaDir, 'does-not-exist'),
        scanMediaDir: () => {},
        mediaExts: new Map([['.jpg', 'image']]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        getPersonWithFaces: () => null,
        rejectFace: () => true,
        reassignFace: () => true,
        unpinFace: () => true,
        setFaceCover: () => ({ ok: true, cover: true }),
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites: () => [],
        toggleFavorite: () => true,
      }),
    );

    const res = await request(app).post('/api/media/duplicates/scan');
    expect(res.status).toBe(500);
  });

  // scanWithReport() does a full load-cache/hash/save-cache cycle — two
  // concurrent runs would each start from the same cache snapshot, and
  // whichever finishes last clobbers the other's freshly computed hashes.
  // Calls the route handler directly (no HTTP round trip) so the two
  // "concurrent" calls have deterministic ordering: a handler runs
  // synchronously up to its first await, so by the time the call
  // expression below returns, dupeScanRunning is already set for the
  // second call to see — no network timing to race.
  test('409s a second scan started while one is already running', async () => {
    // The top-level `require("../lib/faceRoutes")` used by earlier tests in
    // this file already cached the real dedupScanner — reset the registry
    // so mocking it below actually takes effect for this test's require.
    jest.resetModules();
    let releaseScan;
    const scanGate = new Promise((resolve) => {
      releaseScan = resolve;
    });
    jest.doMock('../lib/dedupScanner', () => ({
      scanWithReport: jest.fn(() => scanGate),
      clearScanReport: jest.fn(),
      saveScanReport: jest.fn(),
      loadScanReport: jest.fn(() => null),
    }));

    const { createFaceRoutes } = require('../lib/faceRoutes');
    const router = createFaceRoutes({
      mediaDataDir: mediaDir,
      scanMediaDir: () => {},
      mediaExts: new Map([['.jpg', 'image']]),
      facesBuildIndex: jest.fn(),
      facesStatus: () => ({}),
      getPersons: () => [],
      getFaceCoverage: () => ({ indexed: [], detected: [] }),
      getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
      renamePerson: () => true,
      mergePerson: () => true,
      deletePerson: () => true,
      getPersonWithFaces: () => null,
      rejectFace: () => true,
      reassignFace: () => true,
      unpinFace: () => true,
      setFaceCover: () => ({ ok: true, cover: true }),
      deleteMediaFile: () => ({ ok: true }),
      linkPersonJid: () => true,
      getFavorites: () => [],
      toggleFavorite: () => true,
    });

    const layer = router.stack.find(
      (l) => l.route?.path === '/duplicates/scan' && l.route.methods.post,
    );
    const handle = layer.route.stack[0].handle;

    function fakeRes() {
      const res = { statusCode: 200 };
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (body) => {
        res.body = body;
        return res;
      };
      return res;
    }

    const res1 = fakeRes();
    handle({}, res1);
    await Promise.resolve();
    const res2 = fakeRes();
    handle({}, res2);

    expect(res2.statusCode).toBe(409);
    expect(res2.body.error).toMatch(/already running/);
    expect(res1.statusCode).toBe(202);

    releaseScan({
      groups: [],
      total: 0,
      hashed: 0,
      skipped: 0,
      failedUrls: [],
      scannedAt: new Date().toISOString(),
      fileStates: {},
    });
    await new Promise((resolve) => setImmediate(resolve));
  });
});

// thumbnailer isn't an injectable dependency of createFaceRoutes (unlike
// scanMediaDir/getPersons/etc.) — it's required directly, same as
// mediaMeta.js/dedupScanner.js — so this exercises the real module against
// real files. ROLLCALL_DATA_DIR must point at a temp dir (via jest.resetModules()
// + a fresh require), same reasoning as the duplicates/scan describe above.
describe('GET /api/media/thumb/*', () => {
  const sharp = require('sharp');
  let mediaDir;
  let dataDir;
  let origEnv;
  let app;

  beforeEach(async () => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-thumb-route-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-thumb-route-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();

    fs.mkdirSync(path.join(mediaDir, 'sub'));
    await sharp({
      create: { width: 200, height: 200, channels: 3, background: { r: 10, g: 200, b: 40 } },
    })
      .jpeg()
      .toFile(path.join(mediaDir, 'sub', 'a.jpg'));
    fs.writeFileSync(path.join(mediaDir, 'notes.txt'), 'not media');

    const { createFaceRoutes } = require('../lib/faceRoutes');
    const mediaMeta = require('../lib/mediaMeta');
    app = express();
    app.use(
      '/api/media',
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: (dir, base, out) =>
          out.push({ url: '/media-files/sub/a.jpg', type: 'image' }),
        mediaExts: new Map([['.jpg', 'image']]),
        mediaThumbsDir: mediaMeta.THUMBS_DIR,
        showCardPictures: true,
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({}),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed: [], detected: [] }),
        getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
        renamePerson: () => true,
        mergePerson: () => true,
        deletePerson: () => true,
        getPersonWithFaces: (id) =>
          id === 'p1' ? { id, name: 'P', faces: [], mediaUrls: ['/media-files/sub/a.jpg'] } : null,
        rejectFace: () => true,
        reassignFace: () => true,
        unpinFace: () => true,
        setFaceCover: () => ({ ok: true, cover: true }),
        deleteMediaFile: () => ({ ok: true }),
        linkPersonJid: () => true,
        getFavorites: () => [],
        toggleFavorite: () => true,
      }),
    );
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('redirects to a generated grid thumbnail for a nested file', async () => {
    const res = await request(app).get('/api/media/thumb/sub%2Fa.jpg');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/api\/media\/media-thumbs\/grid-[0-9a-f]{40}\.jpg$/);

    const thumbPath = path.join(dataDir, '.media-thumbs', path.basename(res.headers.location));
    expect(fs.existsSync(thumbPath)).toBe(true);
  });

  test('gives a card its own picture once there is one', async () => {
    const { cardFilename } = require('../lib/cardPictures');
    const { thumbFilename } = require('../lib/thumbnailer');
    const locate = async (query) =>
      path.basename(
        (await request(app).get('/api/media/thumb/sub%2Fa.jpg' + query)).headers.location,
      );
    expect(await locate('?card=1')).toBe(thumbFilename('sub/a.jpg'));
    fs.writeFileSync(path.join(dataDir, '.media-thumbs', cardFilename('sub/a.jpg')), 'picture');
    expect(await locate('?card=1')).toBe(cardFilename('sub/a.jpg'));
    // Everything that is not a card keeps the square thumbnail.
    expect(await locate('')).toBe(thumbFilename('sub/a.jpg'));
  });

  test('gives galleries the shape of each card picture that exists', async () => {
    const { cardFilename } = require('../lib/cardPictures');
    const sharp = require('sharp');
    const ratioOf = async (query) =>
      (await request(app).get('/api/media/media-list' + query)).body.files.find(({ url }) =>
        url.endsWith('a.jpg'),
      ).ratio;
    expect(await ratioOf('?gallery=1')).toBeUndefined();
    fs.mkdirSync(path.join(dataDir, '.media-thumbs'), { recursive: true });
    await sharp({ create: { width: 320, height: 400, channels: 3, background: 'red' } })
      .jpeg()
      .toFile(path.join(dataDir, '.media-thumbs', cardFilename('sub/a.jpg')));
    expect(await ratioOf('?gallery=1')).toBe(0.8);
    expect((await request(app).get('/api/media/persons/p1')).body.files[0].ratio).toBe(0.8);
    expect(await ratioOf('')).toBeUndefined();
  });

  test("falls back to the original file when it doesn't exist", async () => {
    const res = await request(app).get('/api/media/thumb/missing.jpg');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/media-files/missing.jpg');
  });

  test('falls back to the original file for an unsupported extension', async () => {
    const res = await request(app).get('/api/media/thumb/notes.txt');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/media-files/notes.txt');
  });

  test('400s a path-traversal attempt instead of reading outside mediaDataDir', async () => {
    const res = await request(app).get('/api/media/thumb/..%2F..%2Fetc%2Fpasswd');
    expect(res.status).toBe(400);
  });

  // The literal-path check above (path.resolve(absPath).startsWith(root))
  // passes for a symlink living inside mediaDataDir even when the symlink
  // itself points outside it — the symlink's own path is "in bounds", only
  // what it resolves to isn't. Confirms the realpathSync re-check actually
  // catches that instead of letting sharp/ffmpeg read (and publicly serve a
  // thumbnail of) whatever the symlink points at.
  test('400s a symlink inside mediaDataDir that escapes to a file outside it', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-thumb-outside-'));
    const outsideFile = path.join(outsideDir, 'secret.jpg');
    await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .jpeg()
      .toFile(outsideFile);
    fs.symlinkSync(outsideFile, path.join(mediaDir, 'escape.jpg'));

    try {
      const res = await request(app).get('/api/media/thumb/escape.jpg');
      expect(res.status).toBe(400);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

// Date filtering must precede pagination for both media scopes and People.
describe('Favorites-style date ranges', () => {
  let tmpDir;
  let app;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dates-'));
    const now = Date.now() / 1000;
    const dates = [now - 60, now - 3 * 86400, now - 20 * 86400, now - 40 * 86400];
    const files = dates.map((createdAt, i) => {
      const name = `date-${i}.jpg`;
      fs.writeFileSync(path.join(tmpDir, name), 'fixture');
      fs.utimesSync(path.join(tmpDir, name), createdAt, createdAt);
      return { url: `/media-files/${name}`, type: 'image', createdAt };
    });
    app = buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (_dir, _base, out) => out.push(...files),
      getPersons: () => files.map((file, i) => ({ id: `p${i}`, mediaUrls: [file.url] })),
    });
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  test.each([
    ['week', 2],
    ['month', 3],
    ['older', 1],
    ['', 4],
  ])('%s filters before pagination and reports matching totals', async (date, total) => {
    for (const route of ['persons', 'media-list']) {
      const res = await request(app).get(`/api/media/${route}?date=${date}&limit=1`);
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(total);
      expect((res.body.persons || res.body.files).length).toBe(1);
    }
  });

  test('today uses the local start of day', async () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const res = await request(app).get('/api/media/media-list?date=today');
    expect(res.status).toBe(200);
    expect(res.body.files.every((file) => file.createdAt * 1000 >= start.getTime())).toBe(true);
    expect(res.body.total).toBeLessThanOrEqual(1);
  });

  test('today follows the browser timezone rather than the server timezone', async () => {
    const now = Date.now();
    for (const offset of [-720, 720]) {
      const day = 86400000;
      const start = Math.floor((now - offset * 60000) / day) * day + offset * 60000;
      const res = await request(app).get(`/api/media/media-list?date=today&dateOffset=${offset}`);
      expect(res.status).toBe(200);
      expect(res.body.files.every((file) => file.createdAt * 1000 >= start)).toBe(true);
      expect(res.body.total).toBe(now - 60000 >= start ? 1 : 0);
    }
  });

  test.each([
    'date=invalid',
    'date=week&date=month',
    'date=today&dateOffset=invalid',
    'date=today&dateOffset=9999',
  ])('rejects %s', async (query) => {
    for (const route of ['persons', 'media-list']) {
      const res = await request(app).get(`/api/media/${route}?${query}`);
      expect(res.status).toBe(400);
    }
  });
});

describe('Maintenance inventory gates', () => {
  test('locked Vault blocks reports, repairs and visual scans', async () => {
    const reconcile = jest.fn();
    const app = buildApp(async () => ({}), {
      vaultConfigured: true,
      vaultSessionSecret: 'test',
      reconcileLibrary: reconcile,
    });
    expect((await request(app).get('/api/media/reconciliation')).status).toBe(409);
    expect((await request(app).post('/api/media/reconciliation/repair').send({})).status).toBe(409);
    expect(
      (await request(app).post('/api/media/reconciliation/index-unindexed').send({})).status,
    ).toBe(409);
    expect((await request(app).get('/api/media/similar-shots')).status).toBe(403);
    expect((await request(app).post('/api/media/similar-shots/scan').send({})).status).toBe(409);
    expect(reconcile).not.toHaveBeenCalled();
  });
  test('invalid visual tolerance cannot start a scan', async () => {
    const app = buildApp(async () => ({}));
    expect(
      (await request(app).post('/api/media/similar-shots/scan').send({ threshold: 64 })).status,
    ).toBe(400);
  });
});

describe('Library reconciliation actions', () => {
  test('queues only files reported as unindexed and repair uses its explicit callback', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-reconciliation-route-'));
    const build = jest.fn().mockResolvedValue({ ok: true });
    const reconcile = jest
      .fn()
      .mockReturnValue({ missing: [], unindexed: ['/media-files/new.jpg'] });
    const app = buildApp(build, {
      mediaDataDir: root,
      reconcileLibrary: reconcile,
      scanMediaDir: (_dir, _base, files) =>
        files.push(
          { url: '/media-files/old.jpg', type: 'image' },
          { url: '/media-files/new.jpg', type: 'image' },
        ),
    });
    try {
      const queued = await request(app).post('/api/media/reconciliation/index-unindexed').send({});
      expect(queued.status).toBe(200);
      expect(queued.body.total).toBe(1);
      expect(build).toHaveBeenCalledWith([{ url: '/media-files/new.jpg', type: 'image' }]);
      const repair = await request(app).post('/api/media/reconciliation/repair').send({});
      expect(repair.status).toBe(200);
      expect(reconcile.mock.calls.some((call) => call[1] === true)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('merge operation logging', () => {
  for (const ok of [true, false]) {
    test(`logs source, target, body and outcome when merge returns ${ok}`, async () => {
      const logger = mergeLogger;
      logger.info.mockClear();
      const body = { mergeInto: 'target' };
      const app = buildApp(async () => ({}), { mergePerson: () => ok });
      const response = await request(app).patch('/api/media/persons/source').send(body);
      expect(response.status).toBe(ok ? 200 : 404);
      const entries = logger.info.mock.calls.map(([message]) => JSON.parse(message));
      expect(entries).toContainEqual({
        event: 'person_merge',
        sourceId: 'source',
        targetId: 'target',
        body,
        status: ok ? 200 : 404,
        outcome: ok ? 'merged' : 'not_found',
      });
    });
  }
  test('logs a failed merge with its target and body before propagating the error', async () => {
    const logger = mergeLogger;
    logger.error.mockClear();
    const app = buildApp(async () => ({}), {
      mergePerson: () => {
        throw new Error('Storage unavailable');
      },
    });
    app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
    const body = { mergeInto: 'target' };
    expect((await request(app).patch('/api/media/persons/source').send(body)).status).toBe(500);
    expect(logger.error.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual({
      event: 'person_merge',
      sourceId: 'source',
      targetId: 'target',
      body,
      status: 500,
      outcome: 'failed',
    });
  });
});

describe('GET /api/media/media-list ?smart=1 (CLIP search)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-smart-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const library = [
    { url: '/media-files/pool.jpg', type: 'image', description: 'summer' },
    { url: '/media-files/dress.mp4', type: 'video', description: 'no words match' },
    { url: '/media-files/secret.jpg', type: 'image', description: 'vaulted' },
    { url: '/media-files/plain.jpg', type: 'image', description: 'nothing' },
  ];

  function smartApp(overrides = {}) {
    return buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => out.push(...library.map((f) => ({ ...f }))),
      ...overrides,
    });
  }

  // Ranks whatever it is given: dress first, then pool; drops the rest.
  function fakeSearch() {
    const scores = {
      '/media-files/dress.mp4': 0.31,
      '/media-files/pool.jpg': 0.27,
      '/media-files/secret.jpg': 0.4,
    };
    return jest.fn(async (text, files) => ({
      ok: true,
      results: files
        .filter((f) => scores[f.url])
        .map((file) => ({ file, score: scores[file.url] }))
        .sort((a, b) => b.score - a.score),
    }));
  }

  test('ranks by visual similarity instead of matching text, with scores', async () => {
    const clipSearch = fakeSearch();
    const res = await request(smartApp({ clipSearch })).get(
      '/api/media/media-list?smart=1&search=red%20dress',
    );

    expect(res.status).toBe(200);
    expect(clipSearch).toHaveBeenCalledWith('red dress', expect.any(Array), { scenes: true });
    // "red dress" matches no caption, but the visual ranking still finds it.
    expect(res.body.files.map((f) => f.url)).toEqual([
      '/media-files/secret.jpg',
      '/media-files/dress.mp4',
      '/media-files/pool.jpg',
    ]);
    expect(res.body.files[1].score).toBe(0.31);
    expect(res.body.total).toBe(3);
  });

  test('keeps the similarity order even when a sort is requested', async () => {
    const res = await request(smartApp({ clipSearch: fakeSearch() })).get(
      '/api/media/media-list?smart=1&search=x&sort=name',
    );
    expect(res.status).toBe(200);
    expect(res.body.files[0].url).toBe('/media-files/secret.jpg');
  });

  test('never ranks or returns vaulted items while the Vault is locked', async () => {
    // Earlier suites call jest.resetModules(), so require faceRoutes and
    // vaultStore together: the spy must land on the instance the routes use.
    const { createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes');
    const vaultStore = require('../lib/vaultStore');
    const decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((f) => (f.url === '/media-files/secret.jpg' ? { ...f, vaultId: 'v1' } : f)),
      );
    try {
      const clipSearch = fakeSearch();
      const app = buildApp(
        jest.fn(),
        {
          mediaDataDir: tmpDir,
          scanMediaDir: (dir, base, out) => out.push(...library.map((f) => ({ ...f }))),
          clipSearch,
          vaultConfigured: true,
          vaultSessionSecret: 'test-secret',
        },
        freshFaceRoutes,
      );
      const res = await request(app).get('/api/media/media-list?smart=1&search=x');

      expect(res.status).toBe(200);
      expect(res.body.files.map((f) => f.url)).not.toContain('/media-files/secret.jpg');
      // The locked item is not even handed to the ranker.
      expect(clipSearch.mock.calls[0][1].map((f) => f.url)).not.toContain(
        '/media-files/secret.jpg',
      );
    } finally {
      decorate.mockRestore();
    }
  });

  test('still applies the type filter, and counts types over the ranked matches', async () => {
    const res = await request(smartApp({ clipSearch: fakeSearch() })).get(
      '/api/media/media-list?smart=1&search=x&type=video',
    );
    expect(res.body.files.map((f) => f.url)).toEqual(['/media-files/dress.mp4']);
    expect(res.body.typeCounts).toEqual({ image: 2, video: 1 });
  });

  describe('with more matches than are shown', () => {
    // 600 photos rank above 600 videos.
    const many = Array.from({ length: 1200 }, (_, i) => ({
      url: `/media-files/${i}.${i < 600 ? 'jpg' : 'mp4'}`,
      type: i < 600 ? 'image' : 'video',
      description: i === 1199 ? '#last' : '',
    }));
    const manyApp = (overrides) =>
      smartApp({
        scanMediaDir: (dir, base, out) => out.push(...many.map((f) => ({ ...f }))),
        clipSearch: async (text, files) => ({
          ok: true,
          results: files.map((file, i) => ({ file, score: 1 - i / 10000 })),
        }),
        ...overrides,
      });
    const list = (query, overrides) =>
      request(manyApp(overrides)).get(`/api/media/media-list?smart=1&search=x&${query}`);

    test('shows the best 500, with counts that add up', async () => {
      const res = await list('offset=480&limit=60');
      expect(res.body.total).toBe(500);
      expect(res.body.files).toHaveLength(20);
      expect(res.body.typeCounts).toEqual({ image: 500, video: 0 });
    });

    test('filters before it cuts the list, so lower matches are not lost', async () => {
      const videos = await list('type=video&limit=1');
      expect(videos.body.files[0].url).toBe('/media-files/600.mp4');
      expect(videos.body.total).toBe(500);
      expect(videos.body.typeCounts).toEqual({ image: 500, video: 500 });

      const tagged = await list('tag=%23last');
      expect(tagged.body.files.map((f) => f.url)).toEqual(['/media-files/1199.mp4']);

      const { scenes } = require('../lib/outdoorScenes.json');
      const { decodeVector } = require('../lib/clipIndex');
      const beach = decodeVector(scenes.find((scene) => scene.name === 'beach').vector);
      const outdoors = await list('place=outdoors', {
        clipVectorFor: (url) => (url === '/media-files/1100.mp4' ? beach : null),
      });
      expect(outdoors.body.files.map((f) => f.url)).toEqual(['/media-files/1100.mp4']);
    });
  });

  test('reports how much of the library is embedded', async () => {
    const clipStatus = jest.fn(() => ({ total: 4, embedded: 3 }));
    const res = await request(smartApp({ clipSearch: fakeSearch(), clipStatus })).get(
      '/api/media/media-list?smart=1&search=x',
    );
    expect(res.body.smart).toEqual({ total: 4, embedded: 3 });
  });

  test('400s without search text', async () => {
    const res = await request(smartApp({ clipSearch: fakeSearch() })).get(
      '/api/media/media-list?smart=1',
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('smart search needs search text');
  });

  test('503s when CLIP search is not wired or the sidecar fails', async () => {
    const notWired = await request(smartApp()).get('/api/media/media-list?smart=1&search=x');
    expect(notWired.status).toBe(503);
    expect(notWired.body.error).toBe('smart_search_unavailable');

    const failing = jest.fn(async () => ({ ok: false, error: 'tagger_not_ready' }));
    const down = await request(smartApp({ clipSearch: failing })).get(
      '/api/media/media-list?smart=1&search=x',
    );
    expect(down.status).toBe(503);
    expect(down.body).toEqual({ error: 'smart_search_unavailable', detail: 'tagger_not_ready' });
  });

  test('plain search is unchanged when smart is off', async () => {
    const clipSearch = fakeSearch();
    const res = await request(smartApp({ clipSearch })).get('/api/media/media-list?search=summer');
    expect(res.body.files.map((f) => f.url)).toEqual(['/media-files/pool.jpg']);
    expect(clipSearch).not.toHaveBeenCalled();
  });

  describe('?place=outdoors', () => {
    const { scenes } = require('../lib/outdoorScenes.json');
    const { decodeVector } = require('../lib/clipIndex');
    const vectorOf = (name) => decodeVector(scenes.find((scene) => scene.name === name).vector);
    let vectors;
    beforeEach(() => {
      vectors = {
        '/media-files/pool.jpg': vectorOf('pool'),
        '/media-files/dress.mp4': vectorOf('kitchen'),
        '/media-files/secret.jpg': vectorOf('beach'),
      };
    });
    const outdoorsApp = (overrides) =>
      smartApp({ clipVectorFor: (url) => vectors[url] || null, ...overrides });
    const urls = (res) => res.body.files.map((f) => f.url);

    test('keeps likely outdoor files with their score, and leaves out unknown ones', async () => {
      const res = await request(outdoorsApp()).get('/api/media/media-list?place=outdoors');
      expect(res.status).toBe(200);
      expect(urls(res).sort()).toEqual(['/media-files/pool.jpg', '/media-files/secret.jpg']);
      expect(res.body.files.every((f) => f.outdoorScore >= 0.005)).toBe(true);
      expect(res.body.total).toBe(2);
      expect(res.body.typeCounts).toEqual({ image: 2, video: 0 });
      // plain.jpg has no vector yet: it is counted as not looked at.
      expect(res.body.outdoors).toEqual({ total: 4, embedded: 3 });
    });

    test('combines with text, type and smart search, whose order it keeps', async () => {
      const text = await request(outdoorsApp()).get(
        '/api/media/media-list?place=outdoors&search=summer',
      );
      expect(urls(text)).toEqual(['/media-files/pool.jpg']);
      expect(text.body.outdoors).toEqual({ total: 1, embedded: 1 });
      const videos = await request(outdoorsApp()).get(
        '/api/media/media-list?place=outdoors&type=video',
      );
      expect(urls(videos)).toEqual([]);
      // plain.jpg has no vector, but the type filter leaves it out anyway.
      expect(videos.body.outdoors).toEqual({ total: 1, embedded: 1 });
      expect(videos.body.typeCounts).toEqual({ image: 2, video: 0 });
      const smart = await request(outdoorsApp({ clipSearch: fakeSearch() })).get(
        '/api/media/media-list?place=outdoors&smart=1&search=x',
      );
      expect(urls(smart)).toEqual(['/media-files/secret.jpg', '/media-files/pool.jpg']);
    });

    test('follows a file that is indexed again', async () => {
      const app = outdoorsApp();
      await request(app).get('/api/media/media-list?place=outdoors');
      vectors['/media-files/pool.jpg'] = vectorOf('office');
      const res = await request(app).get('/api/media/media-list?place=outdoors');
      expect(urls(res)).toEqual(['/media-files/secret.jpg']);
    });

    test('counts what is left out only among files the other filters keep', async () => {
      const { createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes');
      const decorate = jest
        .spyOn(require('../lib/vaultStore'), 'decorate')
        .mockImplementation((files) =>
          files.map((f) => ({
            ...f,
            ...(f.url.includes('plain') ? { vaultId: 'v1' } : { provenance: { arrivedAt: 5 } }),
          })),
        );
      try {
        const app = buildApp(
          jest.fn(),
          {
            mediaDataDir: tmpDir,
            scanMediaDir: (dir, base, out) => out.push(...library.map((f) => ({ ...f }))),
            clipVectorFor: (url) => vectors[url] || null,
          },
          freshFaceRoutes,
        );
        const counts = {
          '': { total: 4, embedded: 3 },
          '&vault=unvaulted': { total: 3, embedded: 3 },
          '&vault=vaulted': { total: 1, embedded: 0 },
          '&inbox=all': { total: 3, embedded: 3 },
          '&inbox=reviewed': { total: 0, embedded: 0 },
        };
        for (const [query, outdoors] of Object.entries(counts)) {
          const res = await request(app).get(`/api/media/media-list?place=outdoors${query}`);
          expect([query, res.body.outdoors]).toEqual([query, outdoors]);
          expect(res.body.vaultCounts).toEqual({ vaulted: 0, unvaulted: 2 });
        }
      } finally {
        decorate.mockRestore();
      }
    });

    test('neither lists nor counts files in a locked Vault', async () => {
      // Required together, as in the Vault test above.
      const { createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes');
      const decorate = jest
        .spyOn(require('../lib/vaultStore'), 'decorate')
        .mockImplementation((files) =>
          files.map((f) => (f.url.includes('secret') ? { ...f, vaultId: 'v1' } : f)),
        );
      try {
        const app = buildApp(
          jest.fn(),
          {
            mediaDataDir: tmpDir,
            scanMediaDir: (dir, base, out) => out.push(...library.map((f) => ({ ...f }))),
            clipVectorFor: (url) => vectors[url] || null,
            vaultConfigured: true,
            vaultSessionSecret: 'test-secret',
          },
          freshFaceRoutes,
        );
        const res = await request(app).get('/api/media/media-list?place=outdoors');
        expect(urls(res)).toEqual(['/media-files/pool.jpg']);
        expect(res.body.total).toBe(1);
        expect(res.body.vaultCounts).toEqual({ vaulted: 0, unvaulted: 1 });
        expect(res.body.outdoors).toEqual({ total: 3, embedded: 2 });
      } finally {
        decorate.mockRestore();
      }
    });

    test('400s for another place, 503s without vectors, and is absent when off', async () => {
      for (const query of ['place=indoors', 'place=', 'place=outdoors&place=outdoors']) {
        const res = await request(outdoorsApp()).get(`/api/media/media-list?${query}`);
        expect([query, res.status, res.body.error]).toEqual([
          query,
          400,
          'place must be: outdoors',
        ]);
      }
      const notWired = await request(smartApp()).get('/api/media/media-list?place=outdoors');
      expect(notWired.status).toBe(503);
      expect(notWired.body.error).toBe('outdoors_unavailable');
      const off = await request(outdoorsApp()).get('/api/media/media-list');
      expect(off.body.outdoors).toBeUndefined();
      expect(off.body.files[0].outdoorScore).toBeUndefined();
    });
  });
});

describe('GET /api/media/similar (find more like this)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-similar-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const library = [
    { url: '/media-files/pool.jpg', type: 'image', description: 'summer' },
    { url: '/media-files/dress.mp4', type: 'video', description: 'red dress' },
    { url: '/media-files/secret.jpg', type: 'image', description: 'vaulted' },
    { url: '/media-files/plain.jpg', type: 'image', description: 'nothing' },
  ];

  function similarApp(overrides = {}, routesFactory = createFaceRoutes) {
    return buildApp(
      jest.fn(),
      {
        mediaDataDir: tmpDir,
        scanMediaDir: (dir, base, out) => out.push(...library.map((f) => ({ ...f }))),
        ...overrides,
      },
      routesFactory,
    );
  }

  // Ranks whatever candidates it is given against the source.
  function fakeSimilar() {
    const scores = {
      '/media-files/dress.mp4': 0.91,
      '/media-files/secret.jpg': 0.95,
      '/media-files/plain.jpg': 0.84,
    };
    return jest.fn((url, files) => ({
      ok: true,
      results: files
        .filter((f) => scores[f.url])
        .map((file) => ({ file, score: scores[file.url] }))
        .sort((a, b) => b.score - a.score),
    }));
  }

  // Earlier suites call jest.resetModules(), so require faceRoutes and
  // vaultStore together: the spy must land on the instance the routes use.
  function withVaultedSecret(run) {
    const { createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes');
    const vaultStore = require('../lib/vaultStore');
    const decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((f) => (f.url === '/media-files/secret.jpg' ? { ...f, vaultId: 'v1' } : f)),
      );
    const isVaulted = jest
      .spyOn(vaultStore, 'isVaulted')
      .mockImplementation((rel) => rel === 'secret.jpg');
    return Promise.resolve(run(freshFaceRoutes)).finally(() => {
      decorate.mockRestore();
      isVaulted.mockRestore();
    });
  }

  test('returns the source and its ranked matches, without the source itself', async () => {
    const clipSimilar = fakeSimilar();
    const res = await request(similarApp({ clipSimilar })).get(
      '/api/media/similar?url=%2Fmedia-files%2Fpool.jpg',
    );

    expect(res.status).toBe(200);
    expect(res.body.state).toBe('ok');
    expect(res.body.source).toMatchObject({ url: '/media-files/pool.jpg', description: 'summer' });
    expect(res.body.files.map((f) => f.url)).toEqual([
      '/media-files/secret.jpg',
      '/media-files/dress.mp4',
      '/media-files/plain.jpg',
    ]);
    expect(res.body.files[1].score).toBe(0.91);
    expect(res.body.total).toBe(3);
    expect(clipSimilar).toHaveBeenCalledWith('/media-files/pool.jpg', expect.any(Array));
    expect(clipSimilar.mock.calls[0][1].map((f) => f.url)).not.toContain('/media-files/pool.jpg');
  });

  test('reports a source that has no vector yet as not indexed', async () => {
    const clipSimilar = jest.fn(() => ({ ok: false, error: 'not_indexed' }));
    const res = await request(similarApp({ clipSimilar })).get(
      '/api/media/similar?url=%2Fmedia-files%2Fpool.jpg',
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'not_indexed', files: [], total: 0 });
    expect(res.body.source.url).toBe('/media-files/pool.jpg');
  });

  test('400s without a single url, 404s for media not in the library', async () => {
    const app = similarApp({ clipSimilar: fakeSimilar() });
    expect((await request(app).get('/api/media/similar')).status).toBe(400);
    expect((await request(app).get('/api/media/similar?url=a&url=b')).status).toBe(400);
    const missing = await request(app).get('/api/media/similar?url=%2Fmedia-files%2Fgone.jpg');
    expect(missing.status).toBe(404);
  });

  test('503s when CLIP is not wired', async () => {
    const res = await request(similarApp()).get('/api/media/similar?url=%2Fmedia-files%2Fpool.jpg');
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('similar_unavailable');
  });

  test('while the Vault is locked, vaulted items are neither ranked nor usable as the source', () =>
    withVaultedSecret(async (routes) => {
      const clipSimilar = fakeSimilar();
      const app = similarApp(
        { clipSimilar, vaultConfigured: true, vaultSessionSecret: 'test-secret' },
        routes,
      );

      const res = await request(app).get('/api/media/similar?url=%2Fmedia-files%2Fpool.jpg');
      expect(res.status).toBe(200);
      expect(res.body.files.map((f) => f.url)).toEqual([
        '/media-files/dress.mp4',
        '/media-files/plain.jpg',
      ]);
      expect(clipSimilar.mock.calls[0][1].map((f) => f.url)).not.toContain(
        '/media-files/secret.jpg',
      );

      const locked = await request(app).get('/api/media/similar?url=%2Fmedia-files%2Fsecret.jpg');
      expect(locked.status).toBe(403);
      expect(locked.body).toEqual({ error: 'Vault locked' });
    }));
});

describe('GET /api/media/sound (Sound Trails, RC-75)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-sound-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const espresso = { id: '730', title: 'Espresso', author: 'Sabrina', original: false };
  const library = [
    { url: '/media-files/a.mp4', type: 'video', music: espresso },
    { url: '/media-files/b.mp4', type: 'video', music: { ...espresso } },
    { url: '/media-files/secret.mp4', type: 'video', music: { ...espresso } },
    { url: '/media-files/other.mp4', type: 'video', music: { id: '999', title: 'Other' } },
    { url: '/media-files/silent.mp4', type: 'video' },
  ];

  function soundApp(overrides = {}, routesFactory = createFaceRoutes) {
    return buildApp(
      jest.fn(),
      {
        mediaDataDir: tmpDir,
        scanMediaDir: (dir, base, out) => out.push(...library.map((f) => ({ ...f }))),
        ...overrides,
      },
      routesFactory,
    );
  }

  test('lists the other library media using the same sound', async () => {
    const res = await request(soundApp()).get('/api/media/sound?url=%2Fmedia-files%2Fa.mp4');
    expect(res.status).toBe(200);
    expect(res.body.sound).toEqual(espresso);
    expect(res.body.source.url).toBe('/media-files/a.mp4');
    expect(res.body.files.map((f) => f.url)).toEqual([
      '/media-files/b.mp4',
      '/media-files/secret.mp4',
    ]);
    expect(res.body.total).toBe(2);
  });

  test('a file with no known sound says so instead of matching everything', async () => {
    const res = await request(soundApp()).get('/api/media/sound?url=%2Fmedia-files%2Fsilent.mp4');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sound: null, files: [], total: 0 });
  });

  test('400s without a single url, 404s for media not in the library', async () => {
    const app = soundApp();
    expect((await request(app).get('/api/media/sound')).status).toBe(400);
    expect((await request(app).get('/api/media/sound?url=a&url=b')).status).toBe(400);
    expect((await request(app).get('/api/media/sound?url=%2Fmedia-files%2Fgone.mp4')).status).toBe(
      404,
    );
  });

  test('while the Vault is locked, vaulted media is neither listed nor usable as the source', async () => {
    const { createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes');
    const vaultStore = require('../lib/vaultStore');
    const decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((f) => (f.url === '/media-files/secret.mp4' ? { ...f, vaultId: 'v1' } : f)),
      );
    const isVaulted = jest
      .spyOn(vaultStore, 'isVaulted')
      .mockImplementation((rel) => rel === 'secret.mp4');
    try {
      const app = soundApp(
        { vaultConfigured: true, vaultSessionSecret: 'test-secret' },
        freshFaceRoutes,
      );
      const res = await request(app).get('/api/media/sound?url=%2Fmedia-files%2Fa.mp4');
      expect(res.body.files.map((f) => f.url)).toEqual(['/media-files/b.mp4']);
      expect(res.body.total).toBe(1);
      const locked = await request(app).get('/api/media/sound?url=%2Fmedia-files%2Fsecret.mp4');
      expect(locked.status).toBe(403);
    } finally {
      decorate.mockRestore();
      isVaulted.mockRestore();
    }
  });
});

describe('screen labels: sites, handles and apps seen on screen', () => {
  let tmpDir;
  let decorate;
  let freshFaceRoutes;
  // Four Library files and three Vault ones carry the same handle; the site
  // is only ever seen in the Vault.
  const LIBRARY = [1, 2, 3, 4].map((n) => `/media-files/open-${n}.jpg`);
  const VAULT = [1, 2, 3].map((n) => `/media-files/hidden-${n}.jpg`);

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-labels-'));
    // Required together, as in the /similar suite: the spy must land on the
    // vaultStore the routes use.
    ({ createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes'));
    const vaultStore = require('../lib/vaultStore');
    decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((file) => (VAULT.includes(file.url) ? { ...file, vaultId: 'v' } : file)),
      );
  });
  afterEach(() => {
    decorate.mockRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function labelApp(extra = {}) {
    const deps = {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        for (const url of [...LIBRARY, ...VAULT]) out.push({ url, type: 'image', size: 1 });
        out.push({ url: '/media-files/plain.jpg', type: 'image', size: 1 });
      },
      ocrText: (url) => {
        if (VAULT.includes(url)) return '@garden_club lakehouse.com';
        return LIBRARY.includes(url) ? '@garden_club' : '';
      },
      ...extra,
    };
    return buildApp(jest.fn(), deps, freshFaceRoutes);
  }
  const locked = { vaultConfigured: true, vaultSessionSecret: 'test-secret' };
  const counts = (res) => res.body.labels.map(({ label, count }) => [label, count]);

  test('counts Library and Vault together, or one of them', async () => {
    const app = labelApp();
    expect(counts(await request(app).get('/api/media/screen-labels'))).toEqual([
      ['@garden_club', 7],
      ['lakehouse.com', 3],
    ]);
    expect(counts(await request(app).get('/api/media/screen-labels?vault=unvaulted'))).toEqual([
      ['@garden_club', 4],
    ]);
    expect((await request(app).get('/api/media/screen-labels?vault=all')).status).toBe(400);
  });

  test('a locked Vault adds no labels, counts or covers', async () => {
    const res = await request(labelApp(locked)).get('/api/media/screen-labels');
    expect(counts(res)).toEqual([['@garden_club', 4]]);
    expect(JSON.stringify(res.body)).not.toContain('hidden');
    expect(JSON.stringify(res.body)).not.toContain('lakehouse');
    const vault = await request(labelApp(locked)).get('/api/media/screen-labels?vault=vaulted');
    expect(vault.status).toBe(403);
  });

  test('media-list ?label= returns as many files as the label counted', async () => {
    const list = async (app, query) =>
      (await request(app).get(`/api/media/media-list?${query}`)).body.total;
    const app = labelApp();
    expect(await list(app, 'label=%40garden_club')).toBe(7);
    expect(await list(app, 'label=%40garden_club&vault=unvaulted')).toBe(4);
    expect(await list(app, 'label=unknown.com')).toBe(0);
    expect(await list(labelApp(locked), 'label=%40garden_club')).toBe(4);
    expect(await list(labelApp(locked), 'label=lakehouse.com')).toBe(0);
    const repeated = await request(app).get('/api/media/media-list?label=a&label=b');
    expect(repeated.status).toBe(400);
  });

  test('other filters narrow a label without changing what it covers', async () => {
    const app = labelApp();
    const narrowed = await request(app).get(
      '/api/media/media-list?label=%40garden_club&search=open-1',
    );
    expect(narrowed.body.files.map((file) => file.url)).toEqual(['/media-files/open-1.jpg']);
  });

  test('without OCR there are no labels', async () => {
    const app = labelApp({ ocrText: undefined });
    expect((await request(app).get('/api/media/screen-labels')).body).toEqual({ labels: [] });
    expect((await request(app).get('/api/media/media-list?label=x.com')).body.total).toBe(0);
  });
});

describe('GET /api/media/media-list plain search over on-screen text (OCR)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-ocr-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function ocrApp(ocrText) {
    return buildApp(jest.fn(), {
      mediaDataDir: tmpDir,
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/sign.jpg', type: 'image', description: 'weekend' });
        out.push({ url: '/media-files/other.jpg', type: 'image', description: 'nothing here' });
      },
      ocrText,
    });
  }

  test('matches text read from the picture, case-insensitively', async () => {
    const ocrText = jest.fn((url) =>
      url === '/media-files/sign.jpg' ? 'WELCOME TO LAKE ELLIS' : '',
    );
    const res = await request(ocrApp(ocrText)).get('/api/media/media-list?search=lake%20ellis');

    expect(res.status).toBe(200);
    expect(res.body.files.map((f) => f.url)).toEqual(['/media-files/sign.jpg']);
  });

  test('still matches captions, and works without OCR wired', async () => {
    const res = await request(ocrApp(undefined)).get('/api/media/media-list?search=weekend');
    expect(res.body.files.map((f) => f.url)).toEqual(['/media-files/sign.jpg']);
  });

  describe('textMatch: where the search text was seen (RC-73)', () => {
    function matchApp(ocrMatch, extra = {}) {
      return buildApp(jest.fn(), {
        mediaDataDir: tmpDir,
        scanMediaDir: (dir, base, out) => {
          out.push({ url: '/media-files/clip.mp4', type: 'video', description: 'evening' });
          out.push({ url: '/media-files/sign.jpg', type: 'image', description: 'dinner plans' });
        },
        ocrText: (url) => (url === '/media-files/clip.mp4' ? 'POV: dinner at 7:30' : ''),
        ocrMatch,
        ...extra,
      });
    }

    test('attaches the snippet and frame time to hits on the page', async () => {
      const ocrMatch = jest.fn((url) =>
        url === '/media-files/clip.mp4' ? { t: 4, snippet: 'POV: dinner at 7:30' } : null,
      );
      const res = await request(matchApp(ocrMatch)).get(
        '/api/media/media-list?search=Dinner&sort=name',
      );

      expect(res.status).toBe(200);
      const byUrl = Object.fromEntries(res.body.files.map((f) => [f.url, f]));
      expect(byUrl['/media-files/clip.mp4'].textMatch).toEqual({
        t: 4,
        snippet: 'POV: dinner at 7:30',
      });
      // A caption-only hit has no on-screen match.
      expect(byUrl['/media-files/sign.jpg'].textMatch).toBeUndefined();
      expect(ocrMatch).toHaveBeenCalledWith('/media-files/clip.mp4', 'dinner');
    });

    test('only looks up the returned page, and not at all without a search', async () => {
      const ocrMatch = jest.fn(() => ({ t: null, snippet: 'x' }));
      await request(matchApp(ocrMatch)).get('/api/media/media-list?search=e&limit=1');
      expect(ocrMatch).toHaveBeenCalledTimes(1);

      ocrMatch.mockClear();
      const res = await request(matchApp(ocrMatch)).get('/api/media/media-list');
      expect(ocrMatch).not.toHaveBeenCalled();
      expect(res.body.files.every((f) => f.textMatch === undefined)).toBe(true);
    });

    test('a smart search never carries text matches', async () => {
      const ocrMatch = jest.fn(() => ({ t: 4, snippet: 'x' }));
      const clipSearch = jest.fn(async (text, files) => ({
        ok: true,
        results: files.map((file) => ({ file, score: 0.3 })),
      }));
      const res = await request(matchApp(ocrMatch, { clipSearch })).get(
        '/api/media/media-list?smart=1&search=dinner',
      );
      expect(res.status).toBe(200);
      expect(ocrMatch).not.toHaveBeenCalled();
    });
  });
});

describe('Vault-locked grid thumbnails', () => {
  test('reads the faces once, and hides Vault thumbnails whatever the database gets', async () => {
    // A fresh data dir and module set: the Vault file must be in the store that
    // the routes use, and sqliteStore must not point at a removed directory.
    const origEnv = { ...process.env };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-locked-thumbs-data-'));
    process.env.ROLLCALL_DATA_DIR = dataDir;
    jest.resetModules();
    const { createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes');
    const vaultStore = require('../lib/vaultStore');
    const sqliteStore = require('../lib/sqliteStore');
    const { thumbFilename } = require('../lib/thumbnailer');
    const thumbsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-locked-thumbs-'));
    const frameThumb = (sec) => thumbFilename(`album-frame:${sec}:secret.mp4`);
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-locked-media-'));
    for (const name of ['open.mp4', 'secret.mp4'])
      fs.writeFileSync(path.join(mediaDir, name), name);
    const open = thumbFilename('open.mp4');
    const { cardFilename } = require('../lib/cardPictures');
    const cards = [cardFilename('secret.mp4'), cardFilename('open.mp4')];
    for (const name of [frameThumb(1), frameThumb(2), open, ...cards]) {
      fs.writeFileSync(path.join(thumbsDir, name), 'thumbnail bytes');
    }
    vaultStore.createItem({
      storageName: 'secret.mp4',
      originalName: 'secret.mp4',
      type: 'video',
      size: 1,
      sha256: 'secret',
    });
    let frames = { '/media-files/secret.mp4': [{ frameSec: 1 }] };
    const getAlbumFaces = jest.fn(() => frames);
    try {
      const app = buildApp(
        jest.fn(),
        {
          mediaDataDir: mediaDir,
          scanMediaDir: (dir, base, out) => {
            for (const name of ['open.mp4', 'secret.mp4'])
              out.push({ url: `/media-files/${name}`, type: 'video' });
          },
          mediaThumbsDir: thumbsDir,
          getAlbumFaces,
          momentAlbums: sqliteStore.momentAlbums,
          vaultConfigured: true,
          vaultSessionSecret: 'test-secret',
        },
        freshFaceRoutes,
      );
      const thumb = (name) => request(app).get(`/api/media/media-thumbs/${name}`);

      expect((await thumb(frameThumb(1))).status).toBe(403);
      expect((await thumb(open)).status).toBe(200);
      expect((await thumb(cards[0])).status).toBe(403);
      expect((await thumb(cards[1])).status).toBe(200);
      expect((await thumb(frameThumb(1))).status).toBe(403);
      expect(getAlbumFaces).toHaveBeenCalledTimes(1);

      // A later detection adds a frame. Until that is known it stays hidden.
      frames = { '/media-files/secret.mp4': [{ frameSec: 1 }, { frameSec: 2 }] };
      sqliteStore.set('locked-thumbs-test', { bumped: true });
      expect((await thumb(frameThumb(2))).status).toBe(403);
      expect(getAlbumFaces).toHaveBeenCalledTimes(1);

      // A moment saved from the vaulted video is hidden the same way (RC-76).
      const album = sqliteStore.momentAlbums.createAlbum('Moments');
      sqliteStore.momentAlbums.addEntry(album.id, {
        mediaUrl: '/media-files/secret.mp4',
        start: 3.5,
        end: 5,
      });
      fs.writeFileSync(path.join(thumbsDir, frameThumb(3.5)), 'thumbnail bytes');
      expect((await thumb(frameThumb(3.5))).status).toBe(403);
    } finally {
      process.env = origEnv;
      fs.rmSync(thumbsDir, { recursive: true, force: true });
      fs.rmSync(mediaDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

// Host apps wired before resolvePersonPath existed still get slugs from
// getPersons(), so the UI links to /person/<slug> and must not 404.
describe('GET /persons/:id?by=path without a resolvePersonPath option', () => {
  test('resolves a slug through getPersons()', async () => {
    const person = { id: 'p1', name: 'Alice', slug: 'alice', mediaUrls: [], faces: [] };
    const app = buildApp(jest.fn(), {
      getPersons: () => [person],
      getPersonWithFaces: (id) => (id === 'p1' ? person : null),
    });
    const res = await request(app).get('/api/media/persons/alice?by=path');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'p1', slug: 'alice' });
    expect((await request(app).get('/api/media/persons/p1?by=path')).body.id).toBe('p1');
    expect((await request(app).get('/api/media/persons/bob?by=path')).status).toBe(404);
  });
});

describe('Integrity checks', () => {
  test('Vault lock gates the current scan, retained report and all controls', async () => {
    const integrity = {
      status: jest.fn(() => ({ running: true, report: { missing: ['secret'] } })),
      start: jest.fn(),
      cancel: jest.fn(),
      schedule: jest.fn(),
      accept: jest.fn(),
    };
    const app = buildApp(jest.fn(), {
      integrity,
      vaultConfigured: true,
      vaultSessionSecret: 'test',
    });
    expect((await request(app).get('/api/media/integrity')).status).toBe(403);
    for (const action of ['scan', 'cancel', 'schedule', 'accept'])
      expect(
        (
          await request(app)
            .post('/api/media/integrity/' + action)
            .send({})
        ).status,
      ).toBe(403);
    for (const method of Object.values(integrity)) expect(method).not.toHaveBeenCalled();
  });
  test('partial scans cannot authorize reconciliation', async () => {
    const reconcileLibrary = jest.fn();
    const app = buildApp(jest.fn(), {
      mediaDataDir: os.tmpdir(),
      scanMediaDir: () => false,
      reconcileLibrary,
    });
    expect((await request(app).post('/api/media/reconciliation/repair').send({})).status).toBe(409);
    expect(reconcileLibrary).not.toHaveBeenCalled();
  });
  test('portrait maintenance requires Vault access, explicit scope and one active job', async () => {
    const portraits = {
      status: jest.fn(() => ({ running: true })),
      start: jest.fn(() => false),
      cancel: jest.fn((id) => id === 'current'),
    };
    const locked = buildApp(jest.fn(), {
      portraits,
      vaultConfigured: true,
      vaultSessionSecret: 'test',
    });
    expect((await request(locked).get('/api/media/portraits')).status).toBe(403);
    for (const action of ['start', 'cancel'])
      expect(
        (
          await request(locked)
            .post('/api/media/portraits/' + action)
            .send({ all: true })
        ).status,
      ).toBe(403);
    for (const method of Object.values(portraits)) expect(method).not.toHaveBeenCalled();
    const app = buildApp(jest.fn(), { portraits });
    const start = (body) => request(app).post('/api/media/portraits/start').send(body);
    for (const body of [{}, { personId: '' }, { all: true, personId: 'person_1' }])
      expect((await start(body)).status).toBe(400);
    expect((await start({ all: true })).status).toBe(409);
    portraits.start.mockReturnValue(true);
    expect((await start({ personId: 'person_1' })).status).toBe(202);
    expect(portraits.start).toHaveBeenCalledWith('person_1');
    const cancel = (body) => request(app).post('/api/media/portraits/cancel').send(body);
    expect((await cancel({})).status).toBe(400);
    expect((await cancel({ jobId: 'stale' })).status).toBe(409);
    expect((await cancel({ jobId: 'current' })).status).toBe(200);
    expect(portraits.cancel).toHaveBeenCalledWith('current');
  });
  test('integrity controls validate schedules and refuse overlapping scans', async () => {
    const integrity = {
      status: () => ({ running: true }),
      start: jest.fn(() => false),
      schedule: jest.fn(),
      cancel: jest.fn(),
    };
    const app = buildApp(jest.fn(), { integrity });
    const post = (action, body) =>
      request(app)
        .post('/api/media/integrity/' + action)
        .send(body);
    expect((await post('schedule', { days: -1 })).status).toBe(400);
    expect((await post('scan', { verify: 'yes' })).status).toBe(400);
    expect((await post('schedule', { days: 7, verify: true })).status).toBe(200);
    expect(integrity.schedule).toHaveBeenCalledWith(7, true);
    expect((await post('scan', { verify: true })).status).toBe(409);
    expect(integrity.start).toHaveBeenCalledWith(true);
    expect((await post('cancel', {})).status).toBe(200);
    expect(integrity.cancel).toHaveBeenCalledTimes(1);
  });
  test('accepting changed files validates the request and reports stale reports', async () => {
    const integrity = {
      status: () => ({ running: false }),
      start: jest.fn(),
      schedule: jest.fn(),
      cancel: jest.fn(),
      accept: jest.fn(async () => 1),
    };
    const app = buildApp(jest.fn(), { integrity });
    const accept = (body) => request(app).post('/api/media/integrity/accept').send(body);
    for (const body of [{}, { completedAt: '5' }, { completedAt: 5, paths: 'a.jpg' }])
      expect((await accept(body)).status).toBe(400);
    expect((await accept({ completedAt: 5, paths: [1] })).status).toBe(400);
    expect(integrity.accept).not.toHaveBeenCalled();
    expect((await accept({ completedAt: 5, paths: ['a.jpg'] })).status).toBe(200);
    expect(integrity.accept).toHaveBeenLastCalledWith(5, ['a.jpg']);
    expect((await accept({ completedAt: 5 })).status).toBe(200);
    expect(integrity.accept).toHaveBeenLastCalledWith(5, undefined);
    integrity.accept.mockRejectedValueOnce(
      Object.assign(new Error('Report changed. Refresh checks before accepting.'), { status: 409 }),
    );
    const stale = await accept({ completedAt: 4 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/Refresh/);
  });
  test('reconciliation previews include removed folders only when asked, and an offline root blocks', async () => {
    const reconcileLibrary = jest.fn(() => ({ missing: [] }));
    const app = buildApp(jest.fn(), { mediaDataDir: os.tmpdir(), reconcileLibrary });
    expect((await request(app).get('/api/media/reconciliation')).status).toBe(200);
    expect(reconcileLibrary).toHaveBeenLastCalledWith(expect.any(Array), false, {
      includeRemovedFolders: false,
    });
    await request(app).get('/api/media/reconciliation?includeRemovedFolders=true');
    expect(reconcileLibrary).toHaveBeenLastCalledWith(expect.any(Array), false, {
      includeRemovedFolders: true,
    });
    reconcileLibrary.mockClear();
    const offline = buildApp(jest.fn(), {
      mediaDataDir: path.join(os.tmpdir(), 'rollcall-unmounted-' + process.pid),
      reconcileLibrary,
    });
    for (const send of [
      () => request(offline).get('/api/media/reconciliation?includeRemovedFolders=true'),
      () =>
        request(offline)
          .post('/api/media/reconciliation/repair')
          .send({ includeRemovedFolders: true, previewDigest: 'x' }),
    ])
      expect((await send()).status).toBe(409);
    expect(reconcileLibrary).not.toHaveBeenCalled();
  });
});

describe('Slideshow list and captions', () => {
  let tmpDir;
  let decorate;
  let getSharedMediaMeta;
  let freshFaceRoutes;
  const locked = { vaultConfigured: true, vaultSessionSecret: 'test-secret' };
  const FILES = [
    {
      url: '/media-files/a.mp4',
      type: 'video',
      size: 10,
      createdAt: 1700000000,
      author: { name: 'Alice A', handle: '@alice', avatarUrl: '/x.jpg' },
      description: 'Walk #beach',
    },
    { url: '/media-files/b.jpg', type: 'image', author: { name: 'Bob', handle: null } },
    { url: '/media-files/sub/secret.jpg', type: 'image', author: { handle: '@hidden' } },
    { url: '/media-files/plain.jpg', type: 'image' },
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-slideshow-'));
    // Required together, as in the /similar suite: the spies must land on the
    // stores the routes use.
    ({ createFaceRoutes: freshFaceRoutes } = require('../lib/faceRoutes'));
    const vaultStore = require('../lib/vaultStore');
    // Matched by decoded path, as the real decorate() does.
    decorate = jest
      .spyOn(vaultStore, 'decorate')
      .mockImplementation((files) =>
        files.map((file) =>
          vaultStore.relFromUrl(file.url) === 'sub/secret.jpg' ? { ...file, vaultId: 'v' } : file,
        ),
      );
    getSharedMediaMeta = jest
      .spyOn(require('../lib/mediaMeta'), 'getSharedMediaMeta')
      .mockReturnValue({
        'a.mp4': { author: 'Alice A', authorHandle: '@alice', description: 'Walk #beach' },
        'two words.jpg': { description: 'Spaced' },
        'sub/secret.jpg': { description: 'Vault only' },
      });
  });
  afterEach(() => {
    decorate.mockRestore();
    getSharedMediaMeta.mockRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function slideshowApp(extra = {}) {
    const deps = {
      mediaDataDir: tmpDir,
      scanMediaDir: jest.fn((dir, base, out) => {
        out.push(...FILES);
      }),
      mediaExts: new Map([
        ['.jpg', 'image'],
        ['.mp4', 'video'],
      ]),
      ...extra,
    };
    return { app: buildApp(jest.fn(), deps, freshFaceRoutes), scan: deps.scanMediaDir };
  }
  const details = (app, ...urls) =>
    request(app).get(
      `/api/media/media-details?${urls.map((url) => `url=${encodeURIComponent(url)}`).join('&')}`,
    );

  test('lists the whole library from one scan, with only what the filters need', async () => {
    const { app, scan } = slideshowApp();
    const res = await request(app).get('/api/media/slideshow');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      files: [
        { url: '/media-files/a.mp4', type: 'video', person: '@alice' },
        { url: '/media-files/b.jpg', type: 'image', person: 'Bob' },
        { url: '/media-files/sub/secret.jpg', type: 'image', person: '@hidden', vaulted: true },
        { url: '/media-files/plain.jpg', type: 'image' },
      ],
      vaultLocked: false,
    });
    expect(scan).toHaveBeenCalledTimes(1);
  });

  test('is not cut off at the media-list page size', async () => {
    const { app } = slideshowApp({
      scanMediaDir: (dir, base, out) => {
        for (let i = 0; i < 450; i++) out.push({ url: `/media-files/${i}.jpg`, type: 'image' });
      },
    });
    expect((await request(app).get('/api/media/slideshow')).body.files).toHaveLength(450);
  });

  test('a locked Vault keeps its files and people out of the list', async () => {
    const res = await request(slideshowApp(locked).app).get('/api/media/slideshow');
    expect(res.body.files).toHaveLength(3);
    expect(JSON.stringify(res.body)).not.toMatch(/secret|hidden|vaulted/);
    // So the page can say why a Vault-only slideshow is empty.
    expect(res.body.vaultLocked).toBe(true);
  });

  test('an unreadable media directory is an error, not an empty slideshow', async () => {
    const { app } = slideshowApp({ mediaDataDir: path.join(tmpDir, 'gone') });
    expect((await request(app).get('/api/media/slideshow')).status).toBe(500);
  });

  test('media-details returns captions for the given files without scanning', async () => {
    const { app, scan } = slideshowApp();
    const res = await details(
      app,
      '/media-files/a.mp4',
      '/media-files/two%20words.jpg',
      '/media-files/plain.jpg',
    );
    expect(res.status).toBe(200);
    expect(res.body.files).toEqual([
      {
        url: '/media-files/a.mp4',
        type: 'video',
        author: { name: 'Alice A', handle: '@alice', avatarUrl: null },
        description: 'Walk #beach',
      },
      { url: '/media-files/two%20words.jpg', type: 'image', description: 'Spaced' },
      { url: '/media-files/plain.jpg', type: 'image' },
    ]);
    expect(scan).not.toHaveBeenCalled();
  });

  test('media-details leaves out Vault files while it is locked, however the url is written', async () => {
    const urls = [
      '/media-files/sub/secret.jpg',
      '/media-files/sub%2Fsecret.jpg',
      '/media-files/s%75b/secret.jpg',
      '/media-files/./sub/secret.jpg',
    ];
    const res = await details(slideshowApp(locked).app, ...urls);
    expect(res.status).toBe(200);
    expect(res.body.files).toEqual([]);
    const open = await details(slideshowApp().app, urls[0]);
    expect(open.body.files[0].description).toBe('Vault only');
  });

  test('media-details needs 1 to 20 urls', async () => {
    const { app } = slideshowApp();
    expect((await request(app).get('/api/media/media-details')).status).toBe(400);
    const many = Array.from({ length: 21 }, (_, i) => `/media-files/${i}.jpg`);
    expect((await details(app, ...many)).status).toBe(400);
    expect((await details(app, ...many.slice(1))).status).toBe(200);
  });
});

// RC-134: pages that only show the library may use remembered folders;
// anything that acts on a missing file must walk the disk.
describe('listMediaDir', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-list-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const push = (dir, base, out) => {
    out.push({ url: '/media-files/a.jpg', type: 'image', description: '#a' });
    return true;
  };
  function listApp() {
    const scanMediaDir = jest.fn(push);
    const listMediaDir = jest.fn(push);
    const app = buildApp(jest.fn().mockResolvedValue({ ok: true }), {
      mediaDataDir: tmpDir,
      scanMediaDir,
      listMediaDir,
      ocrText: () => '',
      reconcileLibrary: () => ({ missing: [] }),
    });
    return { app, scanMediaDir, listMediaDir };
  }

  test.each([
    'media-list',
    'slideshow',
    'tags',
    'screen-labels',
    'sound?url=%2Fmedia-files%2Fa.jpg',
  ])('GET /%s lists instead of scanning', async (route) => {
    const { app, scanMediaDir, listMediaDir } = listApp();
    expect((await request(app).get(`/api/media/${route}`)).status).toBe(200);
    expect(listMediaDir).toHaveBeenCalledTimes(1);
    expect(scanMediaDir).not.toHaveBeenCalled();
  });

  test('indexing and reconciliation still scan the disk', async () => {
    const { app, scanMediaDir, listMediaDir } = listApp();
    expect((await request(app).post('/api/media/index-faces')).status).toBe(200);
    expect((await request(app).get('/api/media/reconciliation')).status).toBe(200);
    expect(scanMediaDir).toHaveBeenCalledTimes(2);
    expect(listMediaDir).not.toHaveBeenCalled();
  });
});
