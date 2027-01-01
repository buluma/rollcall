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
const { Database } = require('bun:sqlite');
const request = require('./helpers/nativeFetchRequest');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { createMomentAlbumStore } = require('../lib/momentAlbumStore');
const vaultStore = require('../lib/vaultStore');
const auth = require('../lib/auth');

// Moment Albums API (RC-76): curated time ranges from videos, with Library
// and Vault rules applied to every entry.
describe('moment album routes', () => {
  const SECRET = 'test-secret';
  let tmpDir;
  let store;
  let library;
  let isVaulted;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-moments-'));
    const db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    store = createMomentAlbumStore(db);
    library = [
      { url: '/media-files/a.mp4', type: 'video' },
      { url: '/media-files/b.mp4', type: 'video' },
      { url: '/media-files/secret.mp4', type: 'video' },
      { url: '/media-files/photo.jpg', type: 'image' },
    ];
    isVaulted = jest
      .spyOn(vaultStore, 'isVaulted')
      .mockImplementation((rel) => rel === 'secret.mp4');
  });
  afterEach(() => {
    isVaulted.mockRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function app({ vault = false } = {}) {
    const server = express();
    server.use(express.json());
    server.use(
      '/api/media',
      createFaceRoutes({
        mediaDataDir: tmpDir,
        scanMediaDir: (dir, base, out) => out.push(...library.map((f) => ({ ...f }))),
        mediaExts: new Map([['.mp4', 'video']]),
        facesBuildIndex: jest.fn(),
        facesStatus: () => ({ running: false, done: 0, total: 0, phase: 'idle', error: null }),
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
        momentAlbums: store,
        ...(vault ? { vaultConfigured: true, vaultSessionSecret: SECRET } : {}),
      }),
    );
    return server;
  }
  const unlockedCookie = () => `rollcall_vault_session=${auth.signSession(SECRET)}`;

  async function albumWith(entries) {
    const album = store.createAlbum('Moments');
    for (const entry of entries) store.addEntry(album.id, { start: 1, end: 3, ...entry });
    return store.getAlbum(album.id);
  }

  test('creates, lists, renames and deletes albums', async () => {
    const server = app();
    const created = await request(server)
      .post('/api/media/moment-albums')
      .send({ name: ' Recipes ' });
    expect(created.status).toBe(201);
    expect(created.body.album).toMatchObject({ name: 'Recipes', entries: [] });
    const { id } = created.body.album;

    const list = await request(server).get('/api/media/moment-albums');
    expect(list.body.albums).toEqual([
      expect.objectContaining({ id, name: 'Recipes', entryCount: 0, cover: null }),
    ]);

    const renamed = await request(server)
      .patch(`/api/media/moment-albums/${id}`)
      .send({ name: 'Steps' });
    expect(renamed.body.album.name).toBe('Steps');

    expect((await request(server).delete(`/api/media/moment-albums/${id}`)).status).toBe(200);
    expect((await request(server).get(`/api/media/moment-albums/${id}`)).status).toBe(404);
  });

  test('rejects a missing or overlong album name', async () => {
    const server = app();
    expect(
      (await request(server).post('/api/media/moment-albums').send({ name: '  ' })).status,
    ).toBe(400);
    const long = 'x'.repeat(121);
    expect(
      (await request(server).post('/api/media/moment-albums').send({ name: long })).status,
    ).toBe(400);
  });

  test('adds, edits and removes moments from library videos', async () => {
    const server = app();
    const album = store.createAlbum('Moments');
    const added = await request(server)
      .post(`/api/media/moment-albums/${album.id}/entries`)
      .send({ mediaUrl: '/media-files/a.mp4', start: 2, end: 5.5, title: ' The punchline ' });
    expect(added.status).toBe(201);
    expect(added.body.entry).toMatchObject({ start: 2, end: 5.5, title: 'The punchline' });

    const edited = await request(server)
      .patch(`/api/media/moment-albums/${album.id}/entries/${added.body.entry.id}`)
      .send({ end: 7, title: '' });
    expect(edited.body.entry).toMatchObject({ start: 2, end: 7, title: null });

    const detail = await request(server).get(`/api/media/moment-albums/${album.id}`);
    expect(detail.body.album.entries).toEqual([
      expect.objectContaining({ mediaUrl: '/media-files/a.mp4', type: 'video', missing: false }),
    ]);

    const removed = await request(server).delete(
      `/api/media/moment-albums/${album.id}/entries/${added.body.entry.id}`,
    );
    expect(removed.status).toBe(200);
    expect(store.getAlbum(album.id).entries).toEqual([]);
  });

  test('only takes videos in the library, with a valid range', async () => {
    const server = app();
    const album = store.createAlbum('Moments');
    const add = (body) =>
      request(server).post(`/api/media/moment-albums/${album.id}/entries`).send(body);

    const photo = await add({ mediaUrl: '/media-files/photo.jpg', start: 0, end: 1 });
    expect(photo.status).toBe(400);
    expect(photo.body.error).toBe('Only videos can be added to a moment album');
    expect((await add({ mediaUrl: '/media-files/gone.mp4', start: 0, end: 1 })).status).toBe(404);
    const backwards = await add({ mediaUrl: '/media-files/a.mp4', start: 5, end: 2 });
    expect(backwards.status).toBe(400);
    expect(backwards.body.error).toBe('end must be after start');
    expect(
      (await add({ mediaUrl: '/media-files/a.mp4', start: 0, end: 1, title: 'x'.repeat(201) }))
        .status,
    ).toBe(400);
    const noAlbum = await request(server)
      .post('/api/media/moment-albums/missing/entries')
      .send({ mediaUrl: '/media-files/a.mp4', start: 0, end: 1 });
    expect(noAlbum.status).toBe(404);
  });

  test('an entry whose file is gone stays listed and is marked missing', async () => {
    const album = await albumWith([{ mediaUrl: '/media-files/a.mp4' }]);
    library = library.filter((f) => f.url !== '/media-files/a.mp4');
    const detail = await request(app()).get(`/api/media/moment-albums/${album.id}`);
    expect(detail.body.album.entries).toEqual([
      expect.objectContaining({ mediaUrl: '/media-files/a.mp4', missing: true }),
    ]);
  });

  test('the cover is the first moment whose file is there', async () => {
    const album = await albumWith([
      { mediaUrl: '/media-files/gone.mp4' },
      { mediaUrl: '/media-files/b.mp4', start: 2 },
    ]);
    const only = await albumWith([{ mediaUrl: '/media-files/gone.mp4' }]);
    const { albums } = (await request(app()).get('/api/media/moment-albums')).body;
    expect(albums.map(({ id, entryCount, cover }) => [id, entryCount, cover])).toEqual([
      [album.id, 2, { mediaUrl: '/media-files/b.mp4', start: 2 }],
      [only.id, 1, null],
    ]);
  });

  test('reorders entries', async () => {
    const album = await albumWith([
      { mediaUrl: '/media-files/a.mp4' },
      { mediaUrl: '/media-files/b.mp4' },
    ]);
    const [a, b] = album.entries.map((e) => e.id);
    const res = await request(app())
      .put(`/api/media/moment-albums/${album.id}/order`)
      .send({ entryIds: [b, a] });
    expect(res.status).toBe(200);
    expect(res.body.album.entries.map((e) => e.id)).toEqual([b, a]);
    const bad = await request(app())
      .put(`/api/media/moment-albums/${album.id}/order`)
      .send({ entryIds: [a] });
    expect(bad.status).toBe(400);
  });

  describe('while the Vault is locked', () => {
    test('vaulted entries are hidden from counts, covers and details', async () => {
      const album = await albumWith([
        { mediaUrl: '/media-files/secret.mp4', title: 'private title' },
        { mediaUrl: '/media-files/a.mp4' },
      ]);
      const server = app({ vault: true });

      const list = await request(server).get('/api/media/moment-albums');
      expect(list.body.albums[0]).toMatchObject({
        entryCount: 1,
        cover: { mediaUrl: '/media-files/a.mp4', start: 1 },
      });
      const detail = await request(server).get(`/api/media/moment-albums/${album.id}`);
      expect(detail.body.album.entries.map((e) => e.mediaUrl)).toEqual(['/media-files/a.mp4']);
      expect(JSON.stringify(detail.body)).not.toContain('private title');

      const open = await request(server)
        .get(`/api/media/moment-albums/${album.id}`)
        .set('Cookie', unlockedCookie());
      expect(open.body.album.entries).toHaveLength(2);
    });

    // Nothing says any more whether a file that is gone was in the Vault (RC-212).
    test('an entry whose file is gone is treated as a Vault entry', async () => {
      const album = await albumWith([
        { mediaUrl: '/media-files/gone.mp4', title: 'private title' },
        { mediaUrl: '/media-files/a.mp4' },
        { mediaUrl: '/media-files/b.mp4' },
      ]);
      const [gone, a, b] = album.entries.map((e) => e.id);
      const server = app({ vault: true });
      const url = `/api/media/moment-albums/${album.id}`;

      const list = await request(server).get('/api/media/moment-albums');
      expect(list.body.albums[0]).toMatchObject({
        entryCount: 2,
        cover: { mediaUrl: '/media-files/a.mp4', start: 1 },
      });
      const detail = await request(server).get(url);
      expect(detail.body.album.entries.map((e) => e.id)).toEqual([a, b]);
      for (const body of [list.body, detail.body])
        expect(JSON.stringify(body)).not.toMatch(/gone|private/);

      const entry = `${url}/entries/${gone}`;
      expect((await request(server).patch(entry).send({ end: 9 })).status).toBe(404);
      expect((await request(server).delete(entry)).status).toBe(404);
      expect((await request(server).delete(url)).status).toBe(403);
      const order = await request(server)
        .put(`${url}/order`)
        .send({ entryIds: [b, a] });
      expect(order.body.album.entries.map((e) => e.id)).toEqual([b, a]);
      expect(store.getAlbum(album.id).entries.map((e) => e.id)).toEqual([gone, b, a]);

      // Adding says the same about a file that is gone and one in the Vault.
      const answers = [];
      for (const name of ['gone', 'secret']) {
        const { status, body } = await request(server)
          .post(`${url}/entries`)
          .send({ mediaUrl: `/media-files/${name}.mp4`, start: 0, end: 1 });
        answers.push([status, body]);
      }
      expect(answers[0]).toEqual(answers[1]);

      const open = await request(server).get(url).set('Cookie', unlockedCookie());
      expect(open.body.album.entries.map((e) => [e.id, e.missing])).toEqual([
        [gone, true],
        [b, false],
        [a, false],
      ]);
      const removed = await request(server).delete(entry).set('Cookie', unlockedCookie());
      expect(removed.status).toBe(200);
    });

    test('vaulted media cannot be added, and hidden entries cannot be edited or removed', async () => {
      const album = await albumWith([{ mediaUrl: '/media-files/secret.mp4' }]);
      const hidden = album.entries[0].id;
      const server = app({ vault: true });

      const add = await request(server)
        .post(`/api/media/moment-albums/${album.id}/entries`)
        .send({ mediaUrl: '/media-files/secret.mp4', start: 0, end: 1 });
      expect(add.status).toBe(403);
      const base = `/api/media/moment-albums/${album.id}/entries/${hidden}`;
      expect((await request(server).patch(base).send({ end: 9 })).status).toBe(404);
      expect((await request(server).delete(base)).status).toBe(404);
      expect(store.getAlbum(album.id).entries).toHaveLength(1);

      const unlockedAdd = await request(server)
        .post(`/api/media/moment-albums/${album.id}/entries`)
        .set('Cookie', unlockedCookie())
        .send({ mediaUrl: '/media-files/secret.mp4', start: 0, end: 1 });
      expect(unlockedAdd.status).toBe(201);
    });

    test('reordering the visible entries keeps hidden ones in their slots', async () => {
      const album = await albumWith([
        { mediaUrl: '/media-files/a.mp4' },
        { mediaUrl: '/media-files/secret.mp4' },
        { mediaUrl: '/media-files/b.mp4' },
      ]);
      const [a, secret, b] = album.entries.map((e) => e.id);
      const res = await request(app({ vault: true }))
        .put(`/api/media/moment-albums/${album.id}/order`)
        .send({ entryIds: [b, a] });

      expect(res.status).toBe(200);
      expect(res.body.album.entries.map((e) => e.id)).toEqual([b, a]);
      expect(store.getAlbum(album.id).entries.map((e) => e.id)).toEqual([b, secret, a]);
    });

    test('an album holding Vault entries cannot be deleted until the Vault is unlocked', async () => {
      const album = await albumWith([{ mediaUrl: '/media-files/secret.mp4' }]);
      const server = app({ vault: true });
      const locked = await request(server).delete(`/api/media/moment-albums/${album.id}`);
      expect(locked.status).toBe(403);
      expect(store.getAlbum(album.id)).not.toBe(null);
      const open = await request(server)
        .delete(`/api/media/moment-albums/${album.id}`)
        .set('Cookie', unlockedCookie());
      expect(open.status).toBe(200);
    });
  });
});
