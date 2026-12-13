import { afterAll, beforeEach, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import express from 'express';

const require = createRequire(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'rollcall-recovery-'));
const previous = process.env.ROLLCALL_DATA_DIR;
process.env.ROLLCALL_DATA_DIR = dir;
const getProfile = mock();
const getProfileWithPosts = mock();
mock.module('../lib/faceSidecarClient', () => ({
  clusterFaces: async () => ({ ok: true, clusters: [], noise: [0, 1] }),
}));
mock.module('../lib/tiktokProfileScraper', () => ({ getProfile, getProfileWithPosts }));
const request = require('../tests/helpers/nativeFetchRequest');
const store = require('../lib/sqliteStore');
const vault = require('../lib/vaultStore');
const indexer = require('../lib/faceIndexer');
const { createTiktokRoutes } = require('../lib/tiktokRoutes');
const { createProfileRecovery } = require('../lib/profileRecovery');
const person = {
  id: 'p',
  name: 'Ada',
  identityHandle: '@old',
  sourceHandles: ['@old'],
  mediaUrls: ['/media-files/a.jpg', '/media-files/b.jpg'],
};
const profile = { ok: true, uniqueId: 'Next', secUid: 'abc', nickname: 'Ada' };
const missing = { ok: false, error: 'user_not_found' };
let recovery;
function client() {
  const app = express();
  app.use(
    express.json(),
    createTiktokRoutes({
      downloadDir: dir,
      getPersons: indexer.getPersons,
      unfavoritePerson: indexer.toggleFavoritePerson,
      profileRecovery: recovery,
      missingAccountStore: {
        get: (id) => store.get('miss', id) || 0,
        set: (id, n) => store.set('miss', n, id),
        clear: (id) => store.remove('miss', id),
      },
    }),
  );
  return request(app);
}
const run = () => client().post('/download-favorites').send({});
const list = async () => (await client().get('/profile-recovery')).body.profiles;
const action = (action, body = {}) =>
  client()
    .post('/profile-recovery')
    .send({ personId: 'p', action, ...body });
const preview = () => action('preview', { handle: '@next' });
const confirm = (token) => action('relink', { token, confirm: true });
beforeEach(() => {
  recovery = createProfileRecovery(store, vault, indexer);
  store.set('face-index', {
    version: 2,
    model: 'buffalo_l',
    dim: 512,
    persons: [person],
    favoritePersons: ['p'],
    faces: [],
  });
  store.remove('tiktok-profile-recovery');
  store.remove('miss');
  store.remove('vault');
  getProfile.mockReset().mockResolvedValue(profile);
  getProfileWithPosts.mockReset().mockResolvedValue(missing);
});
afterAll(() => {
  store.close();
  if (previous === undefined) delete process.env.ROLLCALL_DATA_DIR;
  else process.env.ROLLCALL_DATA_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});
it('keeps sync and failure evidence across router restarts, rechecks without toggling, restores explicitly', async () => {
  getProfileWithPosts.mockResolvedValueOnce({ ok: true, videos: [] });
  await run();
  expect(await list()).toEqual([]);
  await run();
  getProfileWithPosts.mockResolvedValueOnce({
    ok: false,
    error: 'browser_fetch_failed:private detail',
  });
  await run();
  expect((await list())[0]).toMatchObject({
    favorite: true,
    error: 'browser_fetch_failed',
    reason: 'unknown',
    misses: 1,
  });
  await run();
  recovery = createProfileRecovery(store, vault, indexer);
  const [row] = await list();
  expect(row).toMatchObject({
    favorite: false,
    handle: '@old',
    reason: 'not_found',
    mediaCount: 2,
    misses: 2,
  });
  expect(Date.parse(row.lastSync)).toBeLessThanOrEqual(Date.parse(row.lastCheck));
  expect((await action('restore')).status).toBe(409);
  getProfile.mockResolvedValue({ ...profile, uniqueId: 'old' });
  await action('recheck');
  expect((await list())[0]).toMatchObject({
    favorite: false,
    available: true,
    lastSync: row.lastSync,
    error: 'user_not_found',
  });
  expect((await action('restore')).status).toBe(200);
  expect(indexer.isFavoritePerson('p')).toBe(true);
  expect(await list()).toEqual([]);
});
it('requires a fresh confirmed preview, keeps original attribution and monitors the replacement', async () => {
  await run();
  await run();
  const { token } = (await preview()).body;
  expect((await action('relink', { token })).status).toBe(400);
  expect((await confirm(token)).status).toBe(200);
  expect((await confirm(token)).status).toBe(409);
  expect(store.readFaceIndexEntity('persons', 'p')).toMatchObject({
    ...person,
    identityHandle: '@Next',
    mergedHandleAliases: ['@old'],
  });
  const rebuilt = {
    faces: ['@old', '@Next'].map((sourceHandle, i) => ({
      id: String(i),
      mediaUrl: person.mediaUrls[i],
      sourceHandle,
      embedding: Array(512).fill(0),
    })),
  };
  await indexer._private.rebuildPersons(rebuilt, store.get('face-index'));
  expect(rebuilt.persons).toHaveLength(1);
  expect(rebuilt.persons[0]).toMatchObject({
    id: 'p',
    identityHandle: '@Next',
    mediaUrls: expect.arrayContaining(person.mediaUrls),
  });
  expect(rebuilt.faces.map((face) => face.sourceHandle)).toEqual(['@old', '@Next']);
  expect(indexer.isFavoritePerson('p')).toBe(false);
  await action('restore');
  await run();
  expect(getProfileWithPosts).toHaveBeenLastCalledWith('@Next', { count: 20 });
  expect((await list())[0].misses).toBe(1);
});
it('rejects changed upstream identity and a competing alias created during confirmation', async () => {
  await run();
  const first = await preview();
  getProfile.mockResolvedValueOnce({ ...profile, secUid: 'different' });
  expect((await confirm(first.body.token)).status).toBe(409);
  const second = await preview();
  getProfile.mockImplementationOnce(() => {
    store.patchFaceIndex({ persons: [person, { id: 'q', mergedHandleAliases: ['@NEXT'] }] });
    return profile;
  });
  expect((await confirm(second.body.token)).status).toBe(409);
  expect((await preview()).status).toBe(409);
  expect(store.readFaceIndexEntity('persons', 'p').mergedHandleAliases).toBeUndefined();
});
it('filters mixed media and denies access when vaulted during a lookup', async () => {
  await run();
  vault.createItem({ storageName: 'a.jpg' });
  expect((await list())[0].mediaCount).toBe(1);
  getProfile.mockImplementationOnce(() => {
    vault.createItem({ storageName: 'b.jpg' });
    return profile;
  });
  expect((await preview()).status).toBe(404);
  expect(await list()).toEqual([]);
  expect((await action('recheck')).status).toBe(404);
});
it('does not count widespread misses or let a manual failed recheck unfavorite', async () => {
  await run();
  const people = [
    person,
    ...['q', 'r'].map((id) => ({
      ...person,
      id,
      identityHandle: '@' + id,
      sourceHandles: ['@' + id],
    })),
  ];
  store.patchFaceIndex({ persons: people, favoritePersons: ['p', 'q', 'r'] });
  expect((await run()).body.missingAccountsIgnored).toBe(true);
  const rows = await list();
  expect(rows).toHaveLength(3);
  expect(rows.every((row) => row.favorite && row.reason === 'widespread')).toBe(true);
  expect(rows.find((row) => row.personId === 'p').misses).toBe(1);
  getProfile.mockResolvedValue(missing);
  await action('recheck');
  expect(store.get('miss', 'p')).toBe(1);
  expect(indexer.isFavoritePerson('p')).toBe(true);
});
it('invalidates previews when the source identity changes and rejects explicit Vault people', async () => {
  await run();
  const { token } = (await preview()).body;
  store.updateFaceIndexEntity('persons', 'p', (p) => {
    p.identityHandle = '@different';
  });
  expect((await confirm(token)).status).toBe(409);
  vault.setPersonMembership('p', 'Ada', [], true, ['@old']);
  expect(await list()).toEqual([]);
  expect((await preview()).status).toBe(404);
});
