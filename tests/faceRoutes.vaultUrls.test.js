'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

describe('Vault media URLs for nested storage names', () => {
  let mediaDir;
  let dataDir;
  let vaultStore;
  let facesBuildIndex;
  let api;

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-urls-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-urls-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    vaultStore = require('../lib/vaultStore');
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
          ['.jpg', 'image'],
          ['.png', 'image'],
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

  function vaultNested(bytes) {
    fs.mkdirSync(path.join(mediaDir, 'sub dir'));
    fs.writeFileSync(path.join(mediaDir, 'sub dir/nested.png'), bytes);
    return vaultStore.createItem({
      storageName: 'sub dir/nested.png',
      originalName: 'nested.png',
      type: 'image',
      size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    });
  }

  it('queues a restored nested item under the scanner URL', async () => {
    const item = vaultNested(tinyPng);
    const prepared = vaultStore.prepareDelete(mediaDir, '/media-files/sub%20dir/nested.png');
    vaultStore.completeDeletes([prepared]);
    fs.rmSync(path.join(mediaDir, 'sub dir/nested.png'));

    const res = await api.post(`/vault/items/${encodeURIComponent(item.id)}/restore`);
    expect(res.status).toBe(200);
    expect(facesBuildIndex).toHaveBeenCalledWith([
      { vaultId: item.id, url: '/media-files/sub%20dir/nested.png', type: 'image' },
    ]);
  });

  it('reports a duplicate upload of a nested item under the scanner URL', async () => {
    const item = vaultNested(tinyPng);

    const res = await api.post('/upload').attach('files', tinyPng, 'again.png');
    expect(res.status).toBe(201);
    expect(res.body.uploaded).toEqual([
      expect.objectContaining({
        id: item.id,
        url: '/media-files/sub%20dir/nested.png',
        duplicate: true,
      }),
    ]);
  });
});
