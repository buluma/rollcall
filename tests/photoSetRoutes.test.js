'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

// Photo sets: the picker's photos from one library video, shown for approval
// and saved as ordinary library files. The picker itself is stubbed here;
// bun-tests/photoSetPicker.test.js covers it.
describe('photo set routes', () => {
  const SECRET = 'test-secret';
  const VIDEO = '/media-files/clips/dance%20one.mp4';
  let mediaDir;
  let dataDir;
  let vaultStore;
  let mediaMeta;
  let auth;
  let request;
  let facesBuildIndex;
  let pickPhotos;
  let api;

  beforeEach(async () => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'photo-set-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'photo-set-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.mkdirSync(path.join(mediaDir, 'clips'));
    fs.writeFileSync(path.join(mediaDir, 'clips', 'dance one.mp4'), 'video');
    fs.writeFileSync(path.join(mediaDir, 'other.mp4'), 'other video');
    fs.writeFileSync(path.join(mediaDir, 'still.jpg'), 'image');
    vaultStore = require('../lib/vaultStore');
    mediaMeta = require('../lib/mediaMeta');
    auth = require('../lib/auth');
    request = require('./helpers/nativeFetchRequest');
    facesBuildIndex = jest.fn(async () => ({ ok: true }));
    const colours = ['red', 'green', 'blue'];
    const images = await Promise.all(
      colours.map((background) =>
        sharp({ create: { width: 800, height: 600, channels: 3, background } })
          .jpeg()
          .toBuffer(),
      ),
    );
    pickPhotos = jest.fn(async (video, outDir, { onProgress }) => {
      onProgress({ done: 3, total: 3 });
      const photos = images.map((image, i) => {
        const file = path.join(outDir, `${i}.jpg`);
        fs.writeFileSync(file, image);
        return { path: file, sec: i + 0.5, look: i + 1, score: 1, hasFace: i === 0 };
      });
      return { photos };
    });
    api = app();
  });

  afterEach(() => {
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function app(options = {}) {
    const express = require('express');
    const { createFaceRoutes } = require('../lib/faceRoutes');
    const server = express();
    server.use(express.json());
    server.use(
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: () => {},
        mediaExts: new Map([
          ['.mp4', 'video'],
          ['.jpg', 'image'],
        ]),
        facesBuildIndex,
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
        pickPhotos,
        ...options,
      }),
    );
    return server;
  }

  const start = (server = api, url = VIDEO) => request(server).post('/photo-sets').send({ url });
  const current = async (server = api, url = VIDEO) =>
    (await request(server).get(`/photo-sets?url=${encodeURIComponent(url)}`)).body.set;
  async function settled(server = api, url = VIDEO) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const set = await current(server, url);
      if (set?.state !== 'running') return set;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('photo set did not finish');
  }
  const savedFiles = () =>
    fs.readdirSync(path.join(mediaDir, 'clips')).filter((name) => name.endsWith('.jpg'));

  test('makes a set in the background and shows small previews', async () => {
    const started = await start();
    expect(started.status).toBe(202);
    expect(started.body.set).toMatchObject({ state: 'running' });

    const set = await settled();

    expect(set).toMatchObject({ id: started.body.set.id, state: 'ready' });
    expect(set.photos.map(({ sec }) => sec)).toEqual([0.5, 1.5, 2.5]);
    const [, data] = set.photos[0].preview.split('data:image/jpeg;base64,');
    expect((await sharp(Buffer.from(data, 'base64')).metadata()).width).toBe(480);
    expect(pickPhotos.mock.calls[0][0]).toBe(path.join(mediaDir, 'clips', 'dance one.mp4'));
    // Nothing reaches the library, or stays in the temp folder, before approval.
    expect(savedFiles()).toEqual([]);
    expect(fs.existsSync(pickPhotos.mock.calls[0][1])).toBe(false);
  });

  test('saves only the approved photos, next to the video and under its author', async () => {
    mediaMeta.setMediaMeta('clips/dance one.mp4', {
      id: '7123',
      author: 'Dancer',
      authorHandle: 'dancer',
      authorAvatarUrl: '/api/media/media-thumbs/avatar.jpg',
      createdAt: 1733011200,
      sourceUrl: 'https://www.tiktok.com/@dancer/video/7123',
    });
    await start();
    const { id } = await settled();

    const saved = await request(api)
      .post(`/photo-sets/${id}/save`)
      .send({ photos: [0, 2] });

    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ vaulted: false });
    expect(saved.body.saved).toHaveLength(2);
    expect(savedFiles()).toHaveLength(2);
    const rel = vaultStore.relFromUrl(saved.body.saved[0].url);
    expect(rel).toMatch(/^clips\/dance_one-0\.50s-[0-9a-f-]{36}\.jpg$/);
    expect((await sharp(path.join(mediaDir, rel)).metadata()).width).toBe(800);
    const meta = mediaMeta.getMediaMeta(rel);
    expect(meta).toMatchObject({
      author: 'Dancer',
      authorHandle: 'dancer',
      createdAt: 1733011200,
      provenance: { method: 'photo-set', originalName: 'dance one.mp4', importJobId: id },
    });
    // Approving is the review, so the photos do not also land in the Inbox.
    expect(meta.inboxReviewedAt).toBeGreaterThan(0);
    // Deleting a photo must not remove the shared avatar or block the video's post.
    for (const key of ['id', 'authorAvatarUrl', 'sourceUrl']) expect(meta).not.toHaveProperty(key);
    expect(facesBuildIndex.mock.calls[0][0]).toEqual(
      saved.body.saved.map(({ url }) =>
        expect.objectContaining({ url, type: 'image', sourceHandle: 'dancer' }),
      ),
    );
    expect(await current()).toBe(null);
  });

  test('rejects an empty, unknown or repeated selection and keeps the set', async () => {
    await start();
    const { id } = await settled();

    for (const photos of [undefined, [], [3], [-1], ['0'], [0, 0]]) {
      const res = await request(api).post(`/photo-sets/${id}/save`).send({ photos });
      expect(res.status).toBe(400);
    }
    expect(savedFiles()).toEqual([]);
    expect(await current()).toMatchObject({ id, state: 'ready' });
  });

  test('a failed save removes what it wrote and can be tried again', async () => {
    await start();
    const { id } = await settled();
    const recordImport = jest.spyOn(mediaMeta, 'recordImport');
    let calls = 0;
    recordImport.mockImplementation(() => {
      if (++calls === 2) throw new Error('disk full');
    });

    const failed = await request(api)
      .post(`/photo-sets/${id}/save`)
      .send({ photos: [0, 1] });
    recordImport.mockRestore();

    expect(failed.status).toBe(500);
    expect(savedFiles()).toEqual([]);
    expect(fs.readdirSync(path.join(mediaDir, 'clips'))).toEqual(['dance one.mp4']);
    const retried = await request(api)
      .post(`/photo-sets/${id}/save`)
      .send({ photos: [0, 1] });
    expect(retried.status).toBe(201);
  });

  test('discards a set, and cancels one that is still running', async () => {
    let signal;
    pickPhotos.mockImplementationOnce(
      (video, outDir, options) =>
        new Promise((resolve, reject) => {
          signal = options.signal;
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    const { id } = (await start()).body.set;

    expect((await request(api).delete(`/photo-sets/${id}`)).status).toBe(200);
    expect(signal.aborted).toBe(true);
    expect(await current()).toBe(null);

    await start();
    const next = await settled();
    expect((await request(api).delete(`/photo-sets/${next.id}`)).status).toBe(200);
    expect(await current()).toBe(null);
    expect((await request(api).delete('/photo-sets/unknown')).status).toBe(404);
  });

  test('runs one at a time; a finished set gives way to a new one', async () => {
    let finish;
    pickPhotos.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({ photos: [] }))),
    );
    await start();
    expect((await start(api, '/media-files/other.mp4')).status).toBe(409);
    expect(await current(api, '/media-files/other.mp4')).toBe(null);
    finish();
    await settled();

    expect((await start(api, '/media-files/other.mp4')).status).toBe(202);
    await settled(api, '/media-files/other.mp4');
    expect(await current()).toBe(null);
  });

  test('says which video the set belongs to, without its photos', async () => {
    const which = async () => (await request(api).get('/photo-sets/current')).body.set;
    let finish;
    pickPhotos.mockImplementationOnce(async (video, outDir, { onProgress }) => {
      onProgress({ done: 1, total: 4 });
      await new Promise((resolve) => (finish = resolve));
      throw new Error('face detection failed: timeout');
    });
    expect(await which()).toBe(null);

    const { id } = (await start()).body.set;
    expect(await which()).toEqual({
      id,
      url: VIDEO,
      state: 'running',
      done: 1,
      total: 4,
      error: null,
      photoCount: 0,
    });
    finish();
    await settled();
    expect(await which()).toMatchObject({
      state: 'failed',
      error: 'face detection failed: timeout',
    });

    await start(api, '/media-files/other.mp4');
    await settled(api, '/media-files/other.mp4');
    const ready = await which();
    expect(ready).toMatchObject({
      url: '/media-files/other.mp4',
      state: 'ready',
      photoCount: 3,
    });
    expect(ready).not.toHaveProperty('photos');

    await request(api).delete(`/photo-sets/${ready.id}`);
    expect(await which()).toBe(null);
  });

  test('reports why a set could not be made', async () => {
    pickPhotos.mockRejectedValueOnce(new Error('face detection failed: timeout'));
    await start();

    expect(await settled()).toMatchObject({
      state: 'failed',
      error: 'face detection failed: timeout',
    });
  });

  test('accepts only videos inside the library', async () => {
    fs.writeFileSync(path.join(dataDir, 'outside.mp4'), 'outside');
    fs.symlinkSync(path.join(dataDir, 'outside.mp4'), path.join(mediaDir, 'link.mp4'));
    for (const [url, status] of [
      [undefined, 400],
      ['/media-files/still.jpg', 400],
      ['/media-files/..%2Foutside.mp4', 400],
      ['/media-files/link.mp4', 400],
      ['/media-files/gone.mp4', 404],
    ]) {
      expect((await request(api).post('/photo-sets').send({ url })).status).toBe(status);
    }
    expect(pickPhotos).not.toHaveBeenCalled();
  });

  describe('with a locked Vault', () => {
    const cookie = () => `rollcall_vault_session=${auth.signSession(SECRET)}`;
    let locked;

    beforeEach(() => {
      vaultStore.createItem({
        storageName: 'clips/dance one.mp4',
        originalName: 'dance one.mp4',
        type: 'video',
        size: 5,
        sha256: 'a'.repeat(64),
      });
      locked = app({ vaultConfigured: true, vaultSessionSecret: SECRET });
    });

    test('a Vault video and its set stay out of reach', async () => {
      expect((await start(locked)).status).toBe(403);
      const started = await request(locked)
        .post('/photo-sets')
        .set('Cookie', cookie())
        .send({ url: VIDEO });
      const { id } = started.body.set;

      const url = `/photo-sets?url=${encodeURIComponent(VIDEO)}`;
      expect((await request(locked).get(url)).status).toBe(403);
      expect(
        (
          await request(locked)
            .post(`/photo-sets/${id}/save`)
            .send({ photos: [0] })
        ).status,
      ).toBe(403);
      expect((await request(locked).delete(`/photo-sets/${id}`)).status).toBe(403);
    });

    async function readySet() {
      const url = `/photo-sets?url=${encodeURIComponent(VIDEO)}`;
      await request(locked).post('/photo-sets').set('Cookie', cookie()).send({ url: VIDEO });
      for (;;) {
        const { set } = (await request(locked).get(url).set('Cookie', cookie())).body;
        if (set.state !== 'running') return { url, id: set.id };
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    test('which Vault video has a set is only told while unlocked', async () => {
      const { id } = await readySet();

      const whileLocked = await request(locked).get('/photo-sets/current');
      expect(whileLocked.status).toBe(200);
      expect(whileLocked.body).toEqual({ set: null });
      const unlocked = await request(locked).get('/photo-sets/current').set('Cookie', cookie());
      expect(unlocked.body.set).toMatchObject({ id, url: VIDEO });
    });

    // Deleting a Vault video also ends its Vault membership.
    test('deleting the Vault video drops its set instead of unlocking it', async () => {
      const { url, id } = await readySet();
      vaultStore.removeItem(vaultStore.findByRel('clips/dance one.mp4').id);
      fs.rmSync(path.join(mediaDir, 'clips', 'dance one.mp4'));

      expect((await request(locked).get(url)).body).not.toHaveProperty('set.photos');
      expect(
        (
          await request(locked)
            .post(`/photo-sets/${id}/save`)
            .send({ photos: [0] })
        ).status,
      ).toBe(404);
      // The set is gone for good, even if a file with that name comes back.
      fs.writeFileSync(path.join(mediaDir, 'clips', 'dance one.mp4'), 'another video');
      expect((await request(locked).get(url)).body).toEqual({ set: null });
    });

    test('a set made from a Vault video needs the Vault even after the video leaves it', async () => {
      const { url, id } = await readySet();
      vaultStore.releaseFiles(['clips/dance one.mp4']);

      expect((await request(locked).get(url)).status).toBe(403);
      expect((await request(locked).delete(`/photo-sets/${id}`)).status).toBe(403);
      expect((await request(locked).get(url).set('Cookie', cookie())).body.set.id).toBe(id);
    });

    test('another name for a Vault video does not get around the Vault', async () => {
      fs.symlinkSync(
        path.join(mediaDir, 'clips', 'dance one.mp4'),
        path.join(mediaDir, 'alias.mp4'),
      );
      fs.symlinkSync(path.join(mediaDir, 'clips'), path.join(mediaDir, 'linked'));

      // The last one only exists on a case-insensitive disk (macOS).
      for (const url of [
        '/media-files/alias.mp4',
        '/media-files/linked/dance%20one.mp4',
        '/media-files/clips/DANCE%20ONE.mp4',
      ])
        expect([400, 404]).toContain((await start(locked, url)).status);
      expect(pickPhotos).not.toHaveBeenCalled();
    });

    test('photos from a Vault video are in the Vault before their files appear', async () => {
      const unlocked = (req) => req.set('Cookie', cookie());
      await unlocked(request(locked).post('/photo-sets')).send({ url: VIDEO });
      let set;
      do {
        set = (await unlocked(request(locked).get(`/photo-sets?url=${encodeURIComponent(VIDEO)}`)))
          .body.set;
      } while (set.state === 'running');
      const rename = jest.spyOn(fs, 'renameSync');
      const vaultedOnArrival = [];
      rename.mockImplementation((from, to) => {
        vaultedOnArrival.push(vaultStore.isVaulted(path.relative(mediaDir, to)));
        fs.copyFileSync(from, to);
        fs.rmSync(from);
      });

      const saved = await unlocked(request(locked).post(`/photo-sets/${set.id}/save`)).send({
        photos: [0, 1],
      });
      rename.mockRestore();

      expect(saved.status).toBe(201);
      expect(saved.body.vaulted).toBe(true);
      expect(vaultedOnArrival).toEqual([true, true]);
      for (const { url } of saved.body.saved)
        expect(vaultStore.isVaulted(vaultStore.relFromUrl(url))).toBe(true);
    });
  });
});
