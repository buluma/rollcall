'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// The real limits are in GiB. Dividing them by this keeps the route's own
// numbers under test while each GiB of upload takes 1 MiB here.
const SCALE = 1024;
const GIB = 1024 ** 3 / SCALE;

describe('POST /upload size limits', () => {
  let mediaDir;
  let dataDir;
  let api;

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-limits-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-limits-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    const formidable = require('formidable');
    const createForm = formidable.formidable;
    jest.spyOn(formidable, 'formidable').mockImplementation((options) =>
      createForm({
        ...options,
        maxFileSize: options.maxFileSize / SCALE,
        ...(options.maxTotalFileSize && {
          maxTotalFileSize: options.maxTotalFileSize / SCALE,
        }),
      }),
    );
    const { scanMediaDir, MEDIA_EXTS } = require('../lib/mediaScanner');
    const express = require('express');
    const request = require('./helpers/nativeFetchRequest');
    const { createFaceRoutes } = require('../lib/faceRoutes');
    const app = express();
    app.use(
      createFaceRoutes({
        mediaDataDir: mediaDir,
        scanMediaDir,
        mediaExts: MEDIA_EXTS,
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

  // Leaves out the hidden folder uploads are written to while they arrive.
  const storedFiles = () => fs.readdirSync(mediaDir).filter((name) => !name.startsWith('.'));

  const upload = (sizes) =>
    sizes.reduce((req, size, index) => {
      const file = Buffer.alloc(size, index);
      file.write('ftypisom', 4);
      return req.attach('files', file, `clip-${index}.mp4`);
    }, api.post('/upload'));

  it('accepts files that together pass the per-file limit', async () => {
    const res = await upload([GIB, GIB, GIB / 2]);

    expect(res.status).toBe(201);
    expect(res.body.total).toBe(3);
  });

  it('refuses one file over 1 GiB and keeps nothing', async () => {
    const res = await upload([GIB + 1]);

    expect(res.status).toBe(413);
    expect(storedFiles()).toEqual([]);
  });

  it('refuses files over 10 GiB together and keeps nothing', async () => {
    const res = await upload([...Array(10).fill(GIB), 64]);

    expect(res.status).toBe(413);
    expect(storedFiles()).toEqual([]);
  });

  // Formidable deletes its own files just after reporting the refusal, while
  // the route deletes the folder they are in. When they collide, Bun's rm can
  // report success with the folder still there.
  describe('when removing the upload folder reports success but leaves it', () => {
    it('tries again before answering', async () => {
      const rm = jest.spyOn(fs.promises, 'rm').mockImplementationOnce(async () => {});
      const res = await upload([GIB + 1]);

      expect(res.status).toBe(413);
      expect(rm.mock.calls.length).toBe(2);
      expect(fs.readdirSync(mediaDir)).toEqual([]);
    });

    it('gives up with an error when the folder never goes', async () => {
      const logger = require('../lib/logger');
      const logged = jest.spyOn(logger, 'error').mockImplementation(() => {});
      jest.spyOn(fs.promises, 'rm').mockImplementation(async () => {});
      const res = await upload([GIB + 1]);

      expect(res.status).toBe(500);
      expect(res.body.error).toBe('upload temporary files could not be removed');
      expect(logged.mock.calls.length).toBe(1);
    });
  });
});
