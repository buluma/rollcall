'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const HEADER_BYTES = 4096;
const matroskaMagic = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

// A box size, then the brand marker every MP4/MOV carries near its start.
const isoVideo = (size = 64) => {
  const file = Buffer.alloc(size);
  file.writeUInt32BE(32, 0);
  file.write('ftypisom', 4);
  return file;
};
const matroskaVideo = Buffer.concat([matroskaMagic, Buffer.alloc(60)]);

describe('POST /upload video validation', () => {
  let mediaDir;
  let dataDir;
  let api;

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-validation-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-validation-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const express = require('express');
    const request = require('./helpers/nativeFetchRequest');
    const { createFaceRoutes } = require('../lib/faceRoutes');
    const app = express();
    app.use(
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir: () => {},
        mediaExts: new Map(['.mp4', '.mov', '.webm', '.mkv'].map((ext) => [ext, 'video'])),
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
        getFavorites: () => [],
        toggleFavorite: () => true,
        getMediaForPerson: () => null,
      }),
    );
    api = request(app);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    delete process.env.ROLLCALL_MEDIA_DIR;
    delete process.env.ROLLCALL_DATA_DIR;
  });

  it.each([
    ['clip.mp4', isoVideo()],
    ['clip.mov', isoVideo()],
    ['clip.webm', matroskaVideo],
    ['clip.mkv', matroskaVideo],
  ])('accepts %s by its header', async (name, contents) => {
    const res = await api.post('/upload').attach('files', contents, name);

    expect(res.status).toBe(201);
    expect(res.body.uploaded).toHaveLength(1);
  });

  const lateMarker = Buffer.alloc(HEADER_BYTES * 2);
  lateMarker.write('ftyp', HEADER_BYTES);
  it.each([
    ['text named .mp4', 'clip.mp4', Buffer.from('not a video')],
    ['a Matroska file named .mp4', 'clip.mp4', matroskaVideo],
    ['an MP4 file named .webm', 'clip.webm', isoVideo()],
    ['a marker past the first 4096 bytes', 'clip.mp4', lateMarker],
  ])('refuses %s and keeps nothing', async (_, name, contents) => {
    const res = await api.post('/upload').attach('files', contents, name);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('file contents do not match a supported video format');
    expect(fs.readdirSync(mediaDir)).toEqual([]);
  });

  // An upload can be 1 GiB, and the indexer runs on a Raspberry Pi.
  it('never loads a whole video into memory to check its header', async () => {
    const size = HEADER_BYTES * 64;
    const readFileSync = jest.spyOn(fs, 'readFileSync');

    const res = await api.post('/upload').attach('files', isoVideo(size), 'clip.mp4');

    expect(res.status).toBe(201);
    const wholeReads = readFileSync.mock.results.filter(({ value }) => value?.length === size);
    expect(wholeReads).toHaveLength(0);
  });
});
