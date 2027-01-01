'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const clip = (fill) => {
  const file = Buffer.alloc(64, fill);
  file.write('ftypisom', 4);
  return file;
};

// Uploads go to the Vault. A file the Library already has is moved there
// instead of being stored a second time (RC-126).
describe('POST /upload of a file already in the Library', () => {
  let mediaDir;
  let dataDir;
  let vaultStore;
  let mediaMeta;
  let facesBuildIndex;
  let onInboxReviewed;
  let indexed;
  let api;
  let scans;

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-library-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-library-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    vaultStore = require('../lib/vaultStore');
    mediaMeta = require('../lib/mediaMeta');
    const { scanMediaDir, MEDIA_EXTS } = require('../lib/mediaScanner');
    scans = jest.fn(scanMediaDir);
    const express = require('express');
    const request = require('./helpers/nativeFetchRequest');
    const { createFaceRoutes } = require('../lib/faceRoutes');
    facesBuildIndex = jest.fn(async () => ({ ok: true }));
    onInboxReviewed = jest.fn();
    indexed = [];
    const app = express();
    app.use(
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: scans,
        mediaExts: MEDIA_EXTS,
        onInboxReviewed,
        facesBuildIndex,
        facesStatus: () => ({ running: false, done: 0, total: 0, phase: 'idle', error: null }),
        getPersons: () => [],
        getFaceCoverage: () => ({ indexed, detected: [] }),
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

  const addToLibrary = (name, contents) => fs.writeFileSync(path.join(mediaDir, name), contents);

  // A scan of the whole library holds up every other request (RC-208).
  it('looks for a copy without a scan, and not among hidden files', async () => {
    addToLibrary('.hidden.mp4', clip(1));
    addToLibrary('other.mp4', clip(2));
    scans.mockClear();
    const res = await api.post('/upload').attach('files', clip(1), 'new.mp4');
    expect(res.status).toBe(201);
    expect(res.body.uploaded[0]).not.toHaveProperty('duplicate');
    expect(scans).not.toHaveBeenCalled();
  });

  it('moves the existing file into the Vault and drops the uploaded copy', async () => {
    addToLibrary('my clip.mp4', clip(1));
    mediaMeta.setMediaMeta('my clip.mp4', { authorHandle: '@original' });
    indexed = ['/media-files/my%20clip.mp4'];

    const res = await api
      .post('/upload')
      .field('handle', 'someone')
      .attach('files', clip(1), 'copy.mp4');

    expect(res.status).toBe(201);
    const [item] = vaultStore.list();
    expect(res.body.uploaded).toEqual([
      {
        id: item.id,
        url: '/media-files/my%20clip.mp4',
        type: 'video',
        duplicate: true,
        movedFromLibrary: true,
        indexStatus: 'indexed',
      },
    ]);
    expect(item).toMatchObject({ storageName: 'my clip.mp4', originalName: 'my clip.mp4' });
    expect(vaultStore.isVaulted('my clip.mp4')).toBe(true);
    expect(fs.readdirSync(mediaDir)).toEqual(['my clip.mp4']);
    expect(mediaMeta.getMediaMeta('my clip.mp4').authorHandle).toBe('@original');
    expect(facesBuildIndex).not.toHaveBeenCalled();
    expect(onInboxReviewed).toHaveBeenCalledTimes(1);
  });

  it('finds a match in a subfolder', async () => {
    fs.mkdirSync(path.join(mediaDir, 'trip'));
    addToLibrary('trip/a.mp4', clip(1));

    const res = await api.post('/upload').attach('files', clip(1), 'copy.mp4');

    expect(res.body.uploaded[0]).toMatchObject({
      url: '/media-files/trip/a.mp4',
      duplicate: true,
      indexStatus: 'queued',
    });
    expect(vaultStore.isVaulted('trip/a.mp4')).toBe(true);
  });

  it('stores a file that only has the same size as a Library file', async () => {
    addToLibrary('other.mp4', clip(1));

    const res = await api.post('/upload').attach('files', clip(2), 'clip.mp4');

    expect(res.status).toBe(201);
    expect(res.body.uploaded[0]).not.toHaveProperty('duplicate');
    expect(vaultStore.isVaulted('other.mp4')).toBe(false);
    expect(fs.readdirSync(mediaDir)).toHaveLength(2);
    expect(onInboxReviewed).not.toHaveBeenCalled();
  });

  it('recognises a Vault file added through a person, which has no hash', async () => {
    addToLibrary('a-library.mp4', clip(1));
    addToLibrary('b-person.mp4', clip(1));
    vaultStore.setPersonMembership(
      'p1',
      'Taylor',
      [{ storageName: 'b-person.mp4', originalName: 'b-person.mp4', type: 'video', size: 64 }],
      true,
    );

    const res = await api.post('/upload').attach('files', clip(1), 'copy.mp4');

    expect(res.body.uploaded[0]).toMatchObject({
      url: '/media-files/b-person.mp4',
      duplicate: true,
    });
    expect(res.body.uploaded[0]).not.toHaveProperty('movedFromLibrary');
    // Still only there through the person, as before the upload.
    expect(vaultStore.findByRel('b-person.mp4').standalone).toBe(false);
    expect(vaultStore.isVaulted('a-library.mp4')).toBe(false);
    expect(onInboxReviewed).not.toHaveBeenCalled();
  });

  it('moves one file once when the same upload holds two copies of it', async () => {
    addToLibrary('mine.mp4', clip(1));

    const res = await api
      .post('/upload')
      .attach('files', clip(1), 'one.mp4')
      .attach('files', clip(1), 'two.mp4');

    expect(res.status).toBe(201);
    expect(res.body.total).toBe(2);
    expect(new Set(res.body.uploaded.map(({ id }) => id)).size).toBe(1);
    expect(vaultStore.list()).toHaveLength(1);
    expect(fs.readdirSync(mediaDir)).toEqual(['mine.mp4']);
  });

  it('leaves the Library file alone when another file in the upload is refused', async () => {
    addToLibrary('mine.mp4', clip(1));

    const res = await api
      .post('/upload')
      .attach('files', clip(1), 'copy.mp4')
      .attach('files', Buffer.from('not a video'), 'bad.mp4');

    expect(res.status).toBe(400);
    expect(vaultStore.list()).toEqual([]);
    expect(fs.readdirSync(mediaDir)).toEqual(['mine.mp4']);
  });
});
