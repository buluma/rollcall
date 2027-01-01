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

  function routeOptions(options = {}) {
    return {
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
    };
  }

  function app(options = {}) {
    const express = require('express');
    const { createFaceRoutes } = require('../lib/faceRoutes');
    const server = express();
    server.use(express.json());
    server.use(createFaceRoutes(routeOptions(options)));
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

  // The last step of a save, after the Vault and the metadata, fails for the second photo.
  function breakSecondRename() {
    const { renameSync } = fs;
    let calls = 0;
    return jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.partial') && ++calls === 2) throw new Error('disk full');
      return renameSync(from, to);
    });
  }

  test('saves a whole set in one write of the Vault and one of the metadata', async () => {
    await start();
    const { id } = await settled();
    const set = jest.spyOn(require('../lib/sqliteStore'), 'set');
    const answer = await request(api)
      .post(`/photo-sets/${id}/save`)
      .send({ photos: [0, 1] });
    const written = set.mock.calls.map(([namespace]) => namespace);
    set.mockRestore();
    expect(answer.body.saved).toHaveLength(2);
    expect(written.filter((namespace) => namespace === 'media-meta')).toHaveLength(1);
    expect(written.filter((namespace) => namespace === 'vault').length).toBeLessThanOrEqual(1);
  });

  test.each([
    ['moving a file', breakSecondRename],
    [
      'the metadata',
      () =>
        jest.spyOn(mediaMeta, 'recordImports').mockImplementation(() => {
          throw new Error('disk full');
        }),
    ],
  ])('a save that fails at %s removes what it wrote and can be tried again', async (_, fail) => {
    await start();
    const { id } = await settled();
    const broken = fail();

    const failed = await request(api)
      .post(`/photo-sets/${id}/save`)
      .send({ photos: [0, 1] });
    broken.mockRestore();

    expect(failed.status).toBe(500);
    expect(savedFiles()).toEqual([]);
    const left = Object.keys(mediaMeta.getAllMediaMeta()).filter((rel) => rel.endsWith('.jpg'));
    expect(left).toEqual([]);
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

  // A picker that waits for finish(), so a test decides when each run ends.
  function heldPicker() {
    const runs = [];
    pickPhotos.mockImplementation(
      (video, outDir, { signal, onProgress }) =>
        new Promise((resolve, reject) => {
          onProgress({ done: 1, total: 4 });
          runs.push({ video: path.basename(video), signal, finish: resolve, fail: reject });
        }),
    );
    return runs;
  }
  const OTHER = '/media-files/other.mp4';
  const THIRD = '/media-files/third.mp4';
  const overview = async (server = api) =>
    (await request(server).get('/photo-sets/current')).body.sets;
  const states = async () => (await overview()).map(({ url, state }) => [url, state]);
  async function until(check) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('did not happen');
  }

  test('queues sets, makes one at a time and keeps each for review', async () => {
    fs.writeFileSync(path.join(mediaDir, 'third.mp4'), 'third video');
    const runs = heldPicker();
    await start();
    const queued = await start(api, OTHER);
    expect(queued.status).toBe(202);
    expect(queued.body.set).toMatchObject({ state: 'queued', done: 0, photos: [] });
    await start(api, THIRD);
    // Asking again for the same video neither restarts it nor queues it twice.
    expect((await start(api, OTHER)).body.set.id).toBe(queued.body.set.id);
    expect(await states()).toEqual([
      [VIDEO, 'running'],
      [OTHER, 'queued'],
      [THIRD, 'queued'],
    ]);
    expect(runs).toHaveLength(1);

    runs[0].finish({ photos: [] });
    await until(() => runs.length === 2);
    expect(runs[1].video).toBe('other.mp4');
    // One failure does not hold up the rest.
    runs[1].fail(new Error('face detection failed: timeout'));
    await until(() => runs.length === 3);
    runs[2].finish({ photos: [] });
    await settled(api, THIRD);
    expect(await states()).toEqual([
      [VIDEO, 'ready'],
      [OTHER, 'failed'],
      [THIRD, 'ready'],
    ]);
  });

  test('a set can leave the queue, and a cancelled run ends before the next starts', async () => {
    fs.writeFileSync(path.join(mediaDir, 'third.mp4'), 'third video');
    const runs = heldPicker();
    const first = (await start()).body.set;
    const second = (await start(api, OTHER)).body.set;
    await start(api, THIRD);

    expect((await request(api).delete(`/photo-sets/${second.id}`)).status).toBe(200);
    expect((await request(api).delete(`/photo-sets/${first.id}`)).status).toBe(200);
    expect(runs[0].signal.aborted).toBe(true);
    // The picker only stops between two moments of the video.
    expect(await states()).toEqual([[THIRD, 'queued']]);
    expect(runs).toHaveLength(1);
    runs[0].fail(new Error('aborted'));
    await until(() => runs.length === 2);
    expect(runs[1].video).toBe('third.mp4');
  });

  test('skips a queued video that is deleted before its turn', async () => {
    fs.writeFileSync(path.join(mediaDir, 'third.mp4'), 'third video');
    const runs = heldPicker();
    await start();
    await start(api, OTHER);
    await start(api, THIRD);
    fs.rmSync(path.join(mediaDir, 'other.mp4'));
    runs[0].finish({ photos: [] });
    await until(() => runs.length === 2);

    expect(runs[1].video).toBe('third.mp4');
    expect(await states()).toEqual([
      [VIDEO, 'ready'],
      [THIRD, 'running'],
    ]);
  });

  test('a new set for the same video takes the place of its finished one', async () => {
    const { id } = (await start()).body.set;
    await settled();
    const again = (await start()).body.set;

    expect(again.id).not.toBe(id);
    expect((await overview()).map((set) => set.id)).toEqual([again.id]);
  });

  test('holds a limited number of sets, since they stay in memory', async () => {
    heldPicker();
    const urls = Array.from({ length: 11 }, (_, i) => {
      fs.writeFileSync(path.join(mediaDir, `v${i}.mp4`), 'video');
      return `/media-files/v${i}.mp4`;
    });
    for (const url of urls.slice(0, 10)) expect((await start(api, url)).status).toBe(202);

    const refused = await start(api, urls[10]);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('10 photo sets');
    // A set that is already there can still be opened.
    expect((await start(api, urls[3])).status).toBe(202);
    const [, , waiting] = await overview();
    await request(api).delete(`/photo-sets/${waiting.id}`);
    expect((await start(api, urls[10])).status).toBe(202);
  });

  test('lists which videos have a set, without the photos', async () => {
    expect(await overview()).toEqual([]);
    const runs = heldPicker();
    const { id } = (await start()).body.set;
    expect(await overview()).toEqual([
      { id, url: VIDEO, state: 'running', done: 1, total: 4, error: null, photoCount: 0 },
    ]);
    runs[0].fail(new Error('face detection failed: timeout'));
    await settled();
    expect(await overview()).toMatchObject([
      { state: 'failed', error: 'face detection failed: timeout' },
    ]);
  });

  test('gives the photo count of a finished set', async () => {
    const { id } = (await start()).body.set;
    await settled();
    const [ready] = await overview();
    expect(ready).toMatchObject({ id, state: 'ready', photoCount: 3 });
    expect(ready).not.toHaveProperty('photos');
    await request(api).delete(`/photo-sets/${id}`);
    expect(await overview()).toEqual([]);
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
      await start(locked, OTHER);
      const seen = async (...headers) => {
        const req = request(locked).get('/photo-sets/current');
        const res = await (headers.length ? req.set(...headers) : req);
        return res.body.sets.map((set) => set.url);
      };

      expect(await seen()).toEqual([OTHER]);
      expect(await seen('Cookie', cookie())).toEqual([VIDEO, OTHER]);
      expect((await request(locked).delete(`/photo-sets/${id}`)).status).toBe(403);
    });

    test('a locked request cannot replace a set made from a Vault video', async () => {
      const { url, id } = await readySet();
      vaultStore.releaseFiles(['clips/dance one.mp4']);

      expect((await start(locked)).status).toBe(403);
      expect((await request(locked).get(url).set('Cookie', cookie())).body.set.id).toBe(id);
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

  describe('importing a video for its photos', () => {
    const MP4 = Buffer.concat([
      Buffer.from([0, 0, 0, 24]),
      Buffer.from('ftypisom'),
      Buffer.alloc(64),
    ]);
    const send = (fields = {}, { server = api, data = MP4, name = 'room-1.mp4' } = {}) => {
      let req = request(server).post('/photo-sets/import');
      for (const [field, value] of Object.entries({ count: '2', ...fields }))
        req = req.field(field, value);
      return data ? req.attach('files', data, name) : req;
    };
    const read = (id, server = api, kind = 'import') =>
      request(server).get(`/photo-sets/${kind}/${id}`);
    async function finished(id, server = api, kind = 'import') {
      let job;
      await until(async () => {
        job = (await read(id, server, kind)).body.import;
        return job.state === 'done' || job.state === 'failed';
      });
      return job;
    }
    const photos = () =>
      fs
        .readdirSync(mediaDir)
        .filter((name) => name.startsWith('room-1'))
        .sort();
    const leftovers = () => fs.readdirSync(mediaDir).filter((name) => name.startsWith('.rollcall'));

    test.each(['yes', 'no'])('exports the selected JPEGs with save=%s', async (save) => {
      const response = await request(api)
        .post('/photo-sets/export')
        .field('count', '3')
        .field('save', save)
        .attach('files', MP4, 'room-1.mp4');
      expect(response.status).toBe(202);
      expect((await read(response.body.import.id)).status).toBe(404);
      const job = await finished(response.body.import.id, api, 'export');
      expect(job.images).toHaveLength(3);
      expect(Buffer.from(job.images[0], 'base64').subarray(0, 2)).toEqual(Buffer.from([255, 216]));
      expect(photos()).toHaveLength(save === 'yes' ? 3 : 0);
      expect(leftovers()).toEqual([]);
    });

    // The live server uses this router, not Express.
    test('imports and exports can use a picker of their own', async () => {
      const pickImportPhotos = jest.fn(pickPhotos);
      const server = app({ pickImportPhotos });
      for (const kind of ['import', 'export']) {
        const sent = await request(server)
          .post(`/photo-sets/${kind}`)
          .field('count', '2')
          .field('save', 'no')
          .attach('files', MP4, 'room-1.mp4');
        expect((await finished(sent.body.import.id, server, kind)).state).toBe('done');
      }
      expect(pickImportPhotos).toHaveBeenCalledTimes(2);
      pickPhotos.mockClear();

      await start(server);
      expect((await settled(server)).state).toBe('ready');
      expect(pickPhotos).toHaveBeenCalledTimes(1);
      expect(pickImportPhotos).toHaveBeenCalledTimes(2);
    });

    test('imports and exports work on the Bun router too', async () => {
      const { createBunRouter, staticDirectory } = require('../lib/bunRouter');
      const { createFaceRoutes } = require('../lib/faceRoutes');
      const router = createFaceRoutes(
        routeOptions({ routerFactory: createBunRouter, staticFactory: staticDirectory }),
      );
      const dispatch = (target, init) =>
        router.dispatch(new Request(`http://localhost/photo-sets/${target}`, init));
      async function finish(kind, fields) {
        const form = new FormData();
        for (const [name, value] of Object.entries(fields)) form.append(name, value);
        form.append('files', new File([MP4], 'room-1.mp4', { type: 'video/mp4' }));
        const upload = new Request('http://localhost', { method: 'POST', body: form });
        const type = upload.headers.get('content-type');
        const body = await upload.arrayBuffer();
        // A real upload states its size, and the upload parser needs it.
        const headers = { 'Content-Type': type, 'Content-Length': String(body.byteLength) };
        const sent = await dispatch(kind, { method: 'POST', headers, body });
        expect(sent.status).toBe(202);
        const { id } = (await sent.json()).import;
        let job;
        await until(async () => {
          const response = await dispatch(`${kind}/${id}`);
          expect(response.status).toBe(200);
          job = (await response.json()).import;
          return job.state !== 'queued' && job.state !== 'running';
        });
        const other = kind === 'import' ? 'export' : 'import';
        expect((await dispatch(`${other}/${id}`)).status).toBe(404);
        return job;
      }

      const imported = await finish('import', { count: '2' });
      expect(imported).toMatchObject({ state: 'done', saved: 3 });
      expect(imported.images).toBeUndefined();
      const exported = await finish('export', { count: '3', save: 'no' });
      expect(exported).toMatchObject({ state: 'done', saved: 0 });
      expect(exported.images).toHaveLength(3);
    });

    test('saves the photos to the Vault for the account and drops the video', async () => {
      const sent = await send({ handle: 'Demo.Room', sourceUrl: 'https://demo.invalid/room' });
      expect(sent.status).toBe(202);

      const job = await finished(sent.body.import.id);

      expect(job).toMatchObject({ state: 'done', saved: 3, duplicates: 0, error: null });
      expect(pickPhotos.mock.calls[0][2].count).toBe(2);
      expect(photos()).toHaveLength(3);
      expect(photos()[0]).toMatch(/^room-1-0\.50s-[0-9a-f-]{36}\.jpg$/);
      expect(leftovers()).toEqual([]);
      for (const name of photos()) expect(vaultStore.isVaulted(name)).toBe(true);
      const meta = mediaMeta.getMediaMeta(photos()[0]);
      expect(meta).toMatchObject({
        authorHandle: '@demo.room',
        provenance: {
          method: 'photo-set',
          importJobId: job.id,
          sourceUrl: 'https://demo.invalid/room',
          sourceAccount: '@demo.room',
        },
      });
      // Nobody has looked at these, so they wait in the Inbox like an upload.
      expect(meta).not.toHaveProperty('inboxReviewedAt');
      expect(facesBuildIndex.mock.calls[0][0]).toHaveLength(3);
      expect(facesBuildIndex.mock.calls[0][0][0]).toMatchObject({ sourceHandle: '@demo.room' });
      // An import is not a set to review.
      expect(await overview()).toEqual([]);
    });

    test("puts the photos on the account's person once they are scanned", async () => {
      const linkAccountMedia = jest.fn(() => ({ ok: true }));
      const server = app({ linkAccountMedia });
      await finished((await send({ handle: 'demo.room' }, { server })).body.import.id, server);
      await until(() => linkAccountMedia.mock.calls.length);

      expect(facesBuildIndex).toHaveBeenCalledTimes(1);
      const [handle, urls] = linkAccountMedia.mock.calls[0];
      expect(handle).toBe('@demo.room');
      expect(urls.sort()).toEqual(photos().map((name) => `/media-files/${name}`));
    });

    test('adds nothing when the same video arrives again', async () => {
      await finished((await send()).body.import.id);
      const again = await finished((await send()).body.import.id);
      expect(again).toMatchObject({ state: 'done', saved: 0, duplicates: 3 });
      expect(photos()).toHaveLength(3);
    });

    test('works while the Vault is locked and does not answer with photos', async () => {
      const locked = app({ vaultConfigured: true, vaultSessionSecret: SECRET });
      const { id } = (await send({}, { server: locked })).body.import;
      const job = await finished(id, locked);
      expect(Object.keys(job).sort()).toEqual(
        ['done', 'duplicates', 'error', 'id', 'saved', 'state', 'total'].sort(),
      );
      expect(job.state).toBe('done');
    });

    test('refuses bad requests and leaves nothing behind', async () => {
      const responses = [
        await send({}, { data: null }),
        await send({}, { data: Buffer.from('not a video') }),
        await send({}, { name: 'still.jpg' }),
        await send({ handle: 'two words' }),
        await send({ sourceUrl: 'ftp://demo.invalid/' }),
        ...(await Promise.all(['0', '21', '1.5', 'x', ''].map((count) => send({ count })))),
        await send().attach('files', MP4, 'room-2.mp4'),
      ];
      expect(responses.map(({ status }) => status)).toEqual(responses.map(() => 400));
      expect((await read('unknown')).status).toBe(404);
      expect(pickPhotos).not.toHaveBeenCalled();
      expect(leftovers()).toEqual([]);
    });

    test('a failed import reports why, saves nothing and removes the video', async () => {
      pickPhotos.mockRejectedValueOnce(new Error('person detection failed: timeout'));
      const picked = await finished((await send()).body.import.id);
      expect(picked).toMatchObject({ state: 'failed', error: 'person detection failed: timeout' });

      const broken = breakSecondRename();
      const stored = await finished((await send()).body.import.id);
      broken.mockRestore();
      expect(stored).toMatchObject({ state: 'failed', saved: 0, error: 'disk full' });
      expect(photos()).toEqual([]);
      expect(vaultStore.list()).toEqual([]);
      expect(leftovers()).toEqual([]);
    });

    test('waits for sets, and holds a few videos at most', async () => {
      const runs = heldPicker();
      await start();
      const jobs = [];
      for (let i = 0; i < 3; i++) jobs.push((await send()).body.import.id);
      expect((await send()).status).toBe(503);
      expect(leftovers()).toHaveLength(3);
      await start(api, OTHER);

      runs[0].finish({ photos: [] });
      await until(() => runs.length === 2);
      expect(runs[1].video).toBe('other.mp4');
      runs[1].finish({ photos: [] });
      for (const [i, id] of jobs.entries()) {
        await until(() => runs.length === i + 3);
        runs[i + 2].finish({ photos: [] });
        expect(await finished(id)).toMatchObject({ state: 'done', saved: 0 });
      }
      expect(leftovers()).toEqual([]);
    });

    test('removes videos that a restart left behind', () => {
      fs.mkdirSync(path.join(mediaDir, '.rollcall-photo-import-old'));
      app();
      expect(leftovers()).toEqual([]);
    });
  });
});
