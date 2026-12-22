'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

// Uploads from another app (Hentai-Park's vault send) can name the account the
// media came from, so the file joins that handle's person like a TikTok download.
describe('POST /upload with a source handle', () => {
  let mediaDir;
  let dataDir;
  let vaultStore;
  let mediaMeta;
  let facesBuildIndex;
  let api;

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-handle-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-handle-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    vaultStore = require('../lib/vaultStore');
    mediaMeta = require('../lib/mediaMeta');
    const express = require('express');
    const request = require('./helpers/nativeFetchRequest');
    const { createFaceRoutes } = require('../lib/faceRoutes');
    facesBuildIndex = jest.fn(async () => ({ ok: true }));
    const app = express();
    app.use(express.json());
    app.use(
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: () => {},
        mediaExts: new Map([
          ['.png', 'image'],
          ['.mp4', 'video'],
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
        getFavorites: () => [],
        toggleFavorite: () => true,
        getMediaForPerson: () => null,
      }),
    );
    api = request(app);
  });

  afterEach(() => {
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    delete process.env.ROLLCALL_MEDIA_DIR;
    delete process.env.ROLLCALL_DATA_DIR;
  });

  const storedName = (res) => decodeURIComponent(res.body.uploaded[0].url.split('/').pop());

  it('records the handle as the author and indexes the file under it', async () => {
    const res = await api
      .post('/upload')
      .field('handle', '@TaylorLove303')
      .field('sourceUrl', 'https://example.com/room/TaylorLove303')
      .attach('files', tinyPng, 'hp-TaylorLove303-10e3278cbb-0001-1.png');

    expect(res.status).toBe(201);
    const meta = mediaMeta.getMediaMeta(storedName(res));
    // The same shape TikTok downloads store, so a rescan attributes it too.
    expect(meta.authorHandle).toBe('@taylorlove303');
    expect(meta).not.toHaveProperty('sourceUrl');
    expect(meta.provenance).toMatchObject({
      method: 'upload',
      sourceAccount: '@taylorlove303',
      sourceUrl: 'https://example.com/room/TaylorLove303',
      originalName: 'hp-TaylorLove303-10e3278cbb-0001-1.png',
    });
    expect(facesBuildIndex).toHaveBeenCalledWith([
      expect.objectContaining({ url: res.body.uploaded[0].url, sourceHandle: '@taylorlove303' }),
    ]);
  });

  it('adds the file to a vaulted person who already has the handle', async () => {
    vaultStore.setPersonMembership('p1', 'Taylor', [], true, ['@taylorlove303']);

    const res = await api
      .post('/upload')
      .field('handle', 'TaylorLove303')
      .attach('files', tinyPng, 'clip.png');

    expect(res.status).toBe(201);
    expect(vaultStore.personMediaUrls('p1')).toContain(res.body.uploaded[0].url);
  });

  it('leaves an upload without a handle to face clustering', async () => {
    const res = await api.post('/upload').attach('files', tinyPng, 'holiday.png');

    expect(res.status).toBe(201);
    const meta = mediaMeta.getMediaMeta(storedName(res));
    expect(meta).not.toHaveProperty('authorHandle');
    expect(meta.provenance).toMatchObject({ sourceAccount: null, sourceUrl: null });
    expect(facesBuildIndex.mock.calls[0][0][0]).not.toHaveProperty('sourceHandle');
  });

  it('does not reassign a file the vault already has', async () => {
    const first = await api.post('/upload').attach('files', tinyPng, 'first.png');
    const again = await api
      .post('/upload')
      .field('handle', 'someone')
      .attach('files', tinyPng, 'again.png');

    expect(again.status).toBe(201);
    expect(again.body.uploaded[0].duplicate).toBe(true);
    expect(mediaMeta.getMediaMeta(storedName(first))).not.toHaveProperty('authorHandle');
    expect(facesBuildIndex).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a handle with spaces', [['handle', 'bad handle']]],
    ['a handle that is only @', [['handle', '@']]],
    ['an overlong handle', [['handle', 'a'.repeat(65)]]],
    [
      'two handles',
      [
        ['handle', 'one'],
        ['handle', 'two'],
      ],
    ],
    ['a non-http source URL', [['sourceUrl', 'javascript:alert(1)']]],
    ['a source URL with credentials', [['sourceUrl', 'https://user:pass@example.com/']]],
    ['an overlong source URL', [['sourceUrl', `https://example.com/${'a'.repeat(2048)}`]]],
  ])('refuses %s and keeps nothing', async (_, fields) => {
    let req = api.post('/upload');
    for (const [name, value] of fields) req = req.field(name, value);
    const res = await req.attach('files', tinyPng, 'clip.png');

    expect(res.status).toBe(400);
    expect(fs.readdirSync(mediaDir)).toEqual([]);
    expect(vaultStore.list()).toEqual([]);
    expect(facesBuildIndex).not.toHaveBeenCalled();
  });
});
