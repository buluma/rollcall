'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// GET /image-quality: the scores of one library image. The scorer itself is
// stubbed here; bun-tests/imageQuality.test.js covers it.
describe('image quality route', () => {
  const SECRET = 'test-secret';
  const SCORES = { width: 4, height: 3, face: { present: false, score: null, faces: [] } };
  const LIBRARY_IMAGE = '/media-files/album/day%20one.jpg';
  const VAULT_IMAGE = '/media-files/album/private.jpg';
  let mediaDir;
  let dataDir;
  let auth;
  let request;
  let scoreImage;

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-quality-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-quality-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    fs.mkdirSync(path.join(mediaDir, 'album'));
    for (const name of ['day one.jpg', 'private.jpg', 'clip.mp4'])
      fs.writeFileSync(path.join(mediaDir, 'album', name), name);
    auth = require('../lib/auth');
    request = require('./helpers/nativeFetchRequest');
    require('../lib/vaultStore').createItem({
      storageName: 'album/private.jpg',
      originalName: 'private.jpg',
      type: 'image',
      size: 11,
      sha256: 'a'.repeat(64),
    });
    scoreImage = jest.fn(async () => SCORES);
  });

  afterEach(() => {
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function options(extra = {}) {
    return {
      mediaDataDir: mediaDir,
      scanMediaDir: () => {},
      mediaExts: new Map([
        ['.mp4', 'video'],
        ['.jpg', 'image'],
      ]),
      facesBuildIndex: async () => ({ ok: true }),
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
      vaultConfigured: true,
      vaultSessionSecret: SECRET,
      scoreImage,
      ...extra,
    };
  }

  function app(extra) {
    const express = require('express');
    const { createFaceRoutes } = require('../lib/faceRoutes');
    return express().use(createFaceRoutes(options(extra)));
  }

  const pathFor = (url) => `/image-quality?url=${encodeURIComponent(url)}`;
  const cookie = () => `rollcall_vault_session=${auth.signSession(SECRET)}`;
  const answer = ({ status, body }) => ({ status, body });

  test('returns the scores of a library image', async () => {
    const res = await request(app()).get(pathFor(LIBRARY_IMAGE));

    expect(answer(res)).toEqual({ status: 200, body: SCORES });
    expect(scoreImage.mock.calls).toEqual([[path.join(mediaDir, 'album', 'day one.jpg')]]);
  });

  // The live server uses this router, not Express.
  test('works on the Bun router too', async () => {
    const { createBunRouter, staticDirectory } = require('../lib/bunRouter');
    const { createFaceRoutes } = require('../lib/faceRoutes');
    const router = createFaceRoutes(
      options({ routerFactory: createBunRouter, staticFactory: staticDirectory }),
    );
    const send = (url) => router.dispatch(new Request(`http://localhost${pathFor(url)}`));

    const found = await send(LIBRARY_IMAGE);
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual(SCORES);
    expect((await send(VAULT_IMAGE)).status).toBe(404);
  });

  test('refuses anything that is not a library image', async () => {
    const server = app();
    const urls = ['', '/etc/passwd.jpg', '/media-files/../x.jpg', '/media-files/album/clip.mp4'];
    for (const url of urls) expect((await request(server).get(pathFor(url))).status).toBe(400);
    expect((await request(server).get('/image-quality')).status).toBe(400);
    expect(scoreImage).not.toHaveBeenCalled();
  });

  test('a locked Vault image answers exactly like one that does not exist', async () => {
    const server = app();
    const missing = await request(server).get(pathFor('/media-files/album/missing.jpg'));
    expect(missing.status).toBe(404);

    const locked = await request(server).get(pathFor(VAULT_IMAGE));

    expect(answer(locked)).toEqual(answer(missing));
    expect(scoreImage).not.toHaveBeenCalled();

    const unlocked = await request(server).get(pathFor(VAULT_IMAGE)).set('Cookie', cookie());
    expect(answer(unlocked)).toEqual({ status: 200, body: SCORES });
  });

  // The Vault is keyed by the file's own name, so other names must not reach it.
  test('another name for a Vault image, or a link out of the library, is not found', async () => {
    const outside = path.join(dataDir, 'outside.jpg');
    fs.writeFileSync(outside, 'outside');
    fs.symlinkSync(path.join(mediaDir, 'album', 'private.jpg'), path.join(mediaDir, 'alias.jpg'));
    fs.symlinkSync(outside, path.join(mediaDir, 'outside.jpg'));
    const server = app();

    for (const name of ['alias.jpg', 'album/PRIVATE.jpg', 'outside.jpg'])
      expect((await request(server).get(pathFor(`/media-files/${name}`))).status).toBe(404);
    expect(scoreImage).not.toHaveBeenCalled();
  });

  test('a failed measurement is an error with its reason', async () => {
    scoreImage.mockRejectedValueOnce(new Error('face detection failed: timeout'));

    const res = await request(app()).get(pathFor(LIBRARY_IMAGE));

    expect(answer(res)).toEqual({
      status: 500,
      body: { error: 'face detection failed: timeout' },
    });
  });

  test('is not mounted for hosts that do not pass a scorer', async () => {
    const res = await request(app({ scoreImage: undefined })).get(pathFor(LIBRARY_IMAGE));

    expect(res.status).toBe(404);
  });
});
