'use strict';

jest.mock('../lib/vaultStore', () => ({
  relFromUrl: (url) => url.split('/').pop(),
  isVaulted: jest.fn(() => true),
  decorate: (files) => files.map((file) => ({ ...file, vaultId: 'vault' })),
  prepareDelete: jest.fn((_dir, url) => ({ rel: url.split('/').pop() })),
  abortDelete: jest.fn(),
  completeDeletes: jest.fn(),
  activeFinder: () => 'finder',
}));
jest.mock('../lib/mediaMeta', () => ({ deleteMediaMetas: jest.fn() }));
jest.mock('../lib/logger', () => ({ warn: jest.fn() }));

const express = require('express');
const request = require('./helpers/nativeFetchRequest');
const { createFaceRoutes } = require('../lib/faceRoutes');
const vault = require('../lib/vaultStore');
const meta = require('../lib/mediaMeta');
const logger = require('../lib/logger');

const urls = ['a.jpg', 'b.jpg', 'c.jpg'].map((rel) => '/media-files/' + rel);
const a = { rel: 'a.jpg' };
const b = { rel: 'b.jpg' };
const c = { rel: 'c.jpg' };

function mount(options = {}) {
  const app = express();
  app.use(express.json());
  app.use(
    createFaceRoutes({
      mediaDataDir: '/media',
      scanMediaDir: (dir, base, out) => {
        out.push({ url: '/media-files/a.jpg', type: 'image' });
      },
      mediaExts: new Map([['.jpg', 'image']]),
      facesBuildIndex: () => {},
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
      ...options,
    }),
  );
  return request(app);
}

beforeEach(() => jest.clearAllMocks());

test('validates inputs and keeps the unsupported batch response', async () => {
  const single = mount();
  expect((await single.delete('/media').send({})).status).toBe(400);
  expect((await single.delete('/batch').send({ urls })).status).toBe(501);
  const batch = mount({ deleteMediaFiles: jest.fn() });
  for (const invalid of [[], 'bad']) {
    expect((await batch.delete('/batch').send({ urls: invalid })).status).toBe(400);
  }
});

test('locked Vault denies either route before preparation', async () => {
  const api = mount({ vaultConfigured: true, deleteMediaFiles: jest.fn() });
  expect((await api.delete('/media').send({ url: urls[0] })).status).toBe(403);
  expect((await api.delete('/batch').send({ urls })).status).toBe(403);
  expect(vault.prepareDelete).not.toHaveBeenCalled();
});

test('single and batch deletes apply the same Vault-locked rule', async () => {
  // Two active records can share a path in older Vault data; the per-path
  // lookup sees only the first, while decoration sees any member record.
  vault.isVaulted.mockReturnValue(false);
  try {
    const api = mount({ vaultConfigured: true, deleteMediaFiles: jest.fn() });
    expect((await api.delete('/media').send({ url: urls[0] })).status).toBe(403);
    expect((await api.delete('/batch').send({ urls: [urls[0]] })).status).toBe(403);
    expect(vault.prepareDelete).not.toHaveBeenCalled();
  } finally {
    vault.isVaulted.mockReturnValue(true);
  }
});

test('preparation conflicts abort previously prepared batch entries', async () => {
  const deleteMediaFiles = jest.fn();
  const api = mount({ deleteMediaFiles });
  const conflict = () => {
    throw new Error('conflict');
  };
  vault.prepareDelete.mockImplementationOnce(conflict);
  expect((await api.delete('/media').send({ url: urls[0] })).status).toBe(409);
  vault.prepareDelete.mockReturnValueOnce(a).mockImplementationOnce(conflict);
  expect((await api.delete('/batch').send({ urls })).status).toBe(409);
  expect(vault.abortDelete).toHaveBeenCalledWith(a);
  expect(deleteMediaFiles).not.toHaveBeenCalled();
});

test('failed single deletion aborts preparation and retries despite metadata cleanup failure', async () => {
  const deleteMediaFile = jest
    .fn()
    .mockReturnValueOnce({ ok: false, error: 'busy', status: 409 })
    .mockReturnValueOnce({ ok: true, rel: a.rel });
  const api = mount({ deleteMediaFile });
  const failed = await api.delete('/media').send({ url: urls[0] });
  expect(failed.status).toBe(409);
  expect(failed.body).toEqual({ error: 'busy' });
  expect(vault.abortDelete).toHaveBeenCalledWith(a);
  meta.deleteMediaMetas.mockImplementationOnce(() => {
    throw new Error('cleanup');
  });
  const retry = await api.delete('/media').send({ url: urls[0] });
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual({ success: true, trashed: 1 });
  expect(vault.prepareDelete).toHaveBeenCalledTimes(2);
  expect(vault.completeDeletes).toHaveBeenLastCalledWith([a]);
  expect(logger.warn).toHaveBeenCalledTimes(1);
});

test('whole-batch failure aborts all preparations and preserves the host response', async () => {
  const failure = { ok: false, status: 422, error: 'rejected' };
  const api = mount({ deleteMediaFiles: () => failure });
  const response = await api.delete('/batch').send({ urls });
  expect(response.status).toBe(422);
  expect(response.body).toEqual(failure);
  expect(vault.abortDelete.mock.calls).toEqual([[a], [b], [c]]);
  expect(meta.deleteMediaMetas).not.toHaveBeenCalled();
});

test('mixed batch settles by result, continues cleanup and allows retry', async () => {
  const result = {
    ok: true,
    results: [
      { ok: true, url: urls[0], rel: a.rel },
      { ok: false, url: urls[1], rel: b.rel },
      { ok: true, url: urls[2], rel: c.rel },
    ],
  };
  const deleteMediaFiles = jest
    .fn()
    .mockReturnValueOnce(result)
    .mockReturnValueOnce({
      ok: true,
      results: [{ ok: true, url: urls[1], rel: b.rel }],
    });
  const api = mount({ deleteMediaFiles });
  meta.deleteMediaMetas.mockImplementationOnce(() => {
    throw new Error('cleanup');
  });
  const response = await api.delete('/batch').send({ urls });
  expect(response.status).toBe(200);
  // Only the two deleted Vault files count as trashed.
  expect(response.body).toEqual({ ...result, trashed: 2 });
  expect(deleteMediaFiles.mock.calls).toEqual([[urls]]);
  // Both in one call, so the Vault is written once.
  expect(vault.completeDeletes.mock.calls).toEqual([[[a, c]]]);
  expect(vault.abortDelete.mock.calls).toEqual([[b]]);
  // One call for the whole batch, so the metadata store is rewritten once.
  expect(meta.deleteMediaMetas.mock.calls).toEqual([[[a.rel, c.rel]]]);
  expect(logger.warn).toHaveBeenCalledTimes(1);

  expect((await api.delete('/batch').send({ urls: [urls[1]] })).status).toBe(200);
  expect(vault.prepareDelete).toHaveBeenLastCalledWith('/media', urls[1], 'finder');
  expect(vault.completeDeletes).toHaveBeenLastCalledWith([b]);
});
