import { describe, expect, it, mock } from 'bun:test';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers';
import express from 'express';

const require = createRequire(import.meta.url);
const request = require('../tests/helpers/nativeFetchRequest');
mock.module(require.resolve('../lib/logger'), () => ({
  custom: mock(),
  error: mock(),
  warn: mock(),
  info: mock(),
}));
const { createFaceRoutes } = require('../lib/faceRoutes');

function buildApp(facesBuildIndex) {
  const app = express();
  app.use(express.json());
  app.use(
    '/api/media',
    createFaceRoutes({
      mediaDataDir: '/media',
      scanMediaDir: (_dir, _base, out) => {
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
    }),
  );
  return app;
}

describe('face routes under bun:test', () => {
  it('retries an indexing batch when buildIndex initially reports busy', async () => {
    const buildIndex = mock()
      .mockResolvedValueOnce({ ok: false, busy: true })
      .mockResolvedValueOnce({ ok: true, indexed: 1, skipped: [], retryable: false });
    const app = buildApp(buildIndex);

    const response = await request(app).post('/api/media/index-faces');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ started: true, total: 1 });

    // The queue is intentionally asynchronous because the HTTP response is
    // returned before the scan finishes.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    expect(buildIndex).toHaveBeenCalledTimes(2);
    expect(buildIndex).toHaveBeenNthCalledWith(1, [{ url: '/media-files/a.jpg', type: 'image' }]);
    expect(buildIndex).toHaveBeenNthCalledWith(2, [{ url: '/media-files/a.jpg', type: 'image' }]);
  });
});
