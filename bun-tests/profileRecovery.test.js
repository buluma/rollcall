import { afterAll, beforeEach, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers';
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
// The scraper returns TikTok's own lowercase handle except in its meta-tag fallback.
const profile = { ok: true, uniqueId: 'next', secUid: 'abc', nickname: 'Ada' };
const missing = { ok: false, error: 'user_not_found' };
let recovery;
let locked;
let routeOptions;
function client() {
  return request(routes());
}
function routes() {
  const app = express();
  app.use(
    express.json(),
    createTiktokRoutes({
      downloadDir: dir,
      getPersons: indexer.getPersons,
      unfavoritePerson: indexer.toggleFavoritePerson,
      profileRecovery: recovery,
      ...routeOptions,
      missingAccountStore: {
        get: (id) => store.get('miss', id) || 0,
        set: (id, n) => store.set('miss', n, id),
        clear: (id) => store.remove('miss', id),
      },
    }),
  );
  return app;
}
const run = () => client().post('/download-favorites').send({});
const list = async () => (await client().get('/profile-recovery')).body.profiles;
const action = (action, body = {}) =>
  client()
    .post('/profile-recovery')
    .send({ personId: 'p', action, ...body });
const preview = () => action('preview', { handle: '@next' });
const confirm = (token) => action('relink', { token, confirm: true });
const row = () => store.get('tiktok-profile-recovery', 'p');
beforeEach(() => {
  locked = true;
  routeOptions = {};
  store.remove('profile-scheduler');
  recovery = createProfileRecovery(store, vault, indexer, () => locked);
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
    identityHandle: '@next',
    mergedHandleAliases: ['@old'],
  });
  const rebuilt = {
    faces: ['@old', '@next'].map((sourceHandle, i) => ({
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
    identityHandle: '@next',
    mediaUrls: expect.arrayContaining(person.mediaUrls),
  });
  expect(rebuilt.faces.map((face) => face.sourceHandle)).toEqual(['@old', '@next']);
  expect(indexer.isFavoritePerson('p')).toBe(false);
  await action('restore');
  await run();
  expect(getProfileWithPosts).toHaveBeenLastCalledWith('@next', { count: 20 });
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
it('dismisses a row with its evidence until a later qualifying failure', async () => {
  await run();
  expect(await list()).toHaveLength(1);
  const dismissed = await action('dismiss');
  expect(dismissed.status).toBe(200);
  expect(await list()).toEqual([]);
  expect(row()).toMatchObject({ needsReview: false, error: 'user_not_found', misses: 1 });
  expect(row().failedAt).toBeString();
  expect((await action('dismiss')).status).toBe(404);
  getProfileWithPosts.mockResolvedValueOnce({ ok: false, error: 'browser_fetch_failed' });
  await run();
  expect(await list()).toEqual([]);
  await run();
  expect(await list()).toMatchObject([{ personId: 'p', favorite: false, misses: 2 }]);
});
it('queues only missing accounts and auto-unfavorites, but records every failure', async () => {
  for (const error of ['rate_limited', 'browser_fetch_failed:detail', 'tikwm_key_missing']) {
    getProfileWithPosts.mockResolvedValueOnce({ ok: false, error });
    await run();
    expect(await list()).toEqual([]);
    expect(row()).toMatchObject({ needsReview: false, error: error.split(':')[0] });
    expect(row().failedAt).toBe(row().lastCheck);
  }
  getProfileWithPosts.mockResolvedValue({ ok: false, error: 'secUid_not_found' });
  await run();
  expect(await list()).toMatchObject([{ reason: 'missing_identity', favorite: true }]);
  await action('dismiss');
  await run();
  expect(indexer.isFavoritePerson('p')).toBe(false);
  expect(await list()).toMatchObject([{ error: 'secUid_not_found', favorite: false }]);
});
it('lets recovery act during other downloads but not during a favorites run', async () => {
  await run();
  const shared = routes();
  let release;
  const held = () => {
    getProfileWithPosts.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(missing))),
    );
  };
  const recheck = () =>
    request(shared).post('/profile-recovery').send({ personId: 'p', action: 'recheck' });
  const waitForLock = async () => {
    const calls = getProfileWithPosts.mock.calls.length;
    while (getProfileWithPosts.mock.calls.length === calls)
      await new Promise((resolve) => setTimeout(resolve, 5));
  };
  held();
  let download = request(shared).post('/download-profile').send({ username: '@x' }).then();
  await waitForLock();
  expect((await recheck()).status).toBe(200);
  release();
  await download;
  held();
  download = request(shared).post('/download-favorites').send({}).then();
  await waitForLock();
  expect((await recheck()).status).toBe(409);
  release();
  await download;
});
it('answers a locked session as a failed verification when the handle is a Vault person', async () => {
  await run();
  const { token } = (await preview()).body;
  store.patchFaceIndex({
    persons: [person, { id: 'q', name: 'Q', identityHandle: '@next', mediaUrls: [] }],
  });
  vault.setPersonMembership('q', 'Q', [], true, ['@next']);
  getProfile.mockClear();
  const hidden = await preview();
  expect(getProfile).toHaveBeenCalledTimes(1);
  getProfile.mockResolvedValueOnce(missing);
  const unverified = await action('preview', { handle: '@free' });
  expect([hidden.status, hidden.body]).toEqual([unverified.status, unverified.body]);
  expect(hidden.body).toEqual({ error: 'Could not verify the replacement profile' });
  expect((await confirm(token)).status).toBe(409);
  expect(store.readFaceIndexEntity('persons', 'p').identityHandle).toBe('@old');
  locked = false;
  const visible = await preview();
  expect([visible.status, visible.body]).toEqual([
    409,
    { error: 'Handle already belongs to another person' },
  ]);
});
it('relinks a typed mixed-case handle to the lowercase canonical handle', async () => {
  await run();
  // The meta-tag fallback echoes the typed handle instead of TikTok's own.
  getProfile.mockResolvedValue({ ...profile, uniqueId: 'Next' });
  const { body } = await action('preview', { handle: '@Next' });
  expect(body.handle).toBe('@next');
  expect((await confirm(body.token)).status).toBe(200);
  expect(store.readFaceIndexEntity('persons', 'p')).toMatchObject({
    identityHandle: '@next',
    mergedHandleAliases: ['@old'],
  });
  await action('restore');
  await run();
  expect(getProfileWithPosts).toHaveBeenLastCalledWith('@next', { count: 20 });
});
it('warns without blocking when the replacement is a different account', async () => {
  await run();
  await run();
  getProfile.mockResolvedValueOnce({ ...profile, uniqueId: 'old', secUid: 'known' });
  await action('recheck');
  expect(row().secUid).toBe('known');
  getProfile.mockResolvedValueOnce({ ...profile, secUid: 'known' });
  expect((await preview()).body.differentAccount).toBe(false);
  const stranger = (await preview()).body;
  expect(stranger.differentAccount).toBe(true);
  expect((await confirm(stranger.token)).status).toBe(200);
  expect(row().secUid).toBe('abc');
});
// The profile scheduler shares the SQLite store; tick() is never called here.
const withScheduler = (state) => {
  store.set('profile-scheduler', {
    jobs: [],
    monitors: [],
    limits: { concurrency: 1, kib: 0 },
    blockedUntil: 0,
    ...state,
  });
  routeOptions = { schedulerStore: store, schedule: () => {} };
};
it('refuses TikTok lookups while the scheduler is rate limited, but still dismisses', async () => {
  await run();
  withScheduler({ blockedUntil: Date.now() + 600000 });
  for (const response of [await preview(), await action('recheck')]) {
    expect(response.status).toBe(429);
    expect(response.body.error).toMatch(/rate limit/i);
  }
  expect(getProfile).not.toHaveBeenCalled();
  expect((await action('dismiss')).status).toBe(200);
});
it('saves the account ID from a successful favorites sync for the different-account warning', async () => {
  getProfileWithPosts.mockResolvedValueOnce({
    ok: true,
    profile: { uniqueId: 'old', secUid: 'sec-old' },
    videos: [],
  });
  await run();
  expect(row().secUid).toBe('sec-old');
  await run();
  await run();
  expect((await preview()).body.differentAccount).toBe(true);
});
it('moves the old handle monitor to the relinked handle and cancels its queued check', async () => {
  await run();
  await run();
  withScheduler({
    monitors: [{ username: 'old', minutes: 120, nextRun: Date.now() + 3600000 }],
    jobs: [
      {
        id: 'job-old',
        username: 'old',
        trigger: 'monitor',
        status: 'queued',
        limit: 20,
        attempts: 0,
        retryAt: 0,
      },
    ],
  });
  const { token } = (await preview()).body;
  expect((await confirm(token)).status).toBe(200);
  const state = store.get('profile-scheduler');
  expect(state.monitors).toEqual([expect.objectContaining({ username: 'next', minutes: 120 })]);
  expect(state.jobs).toEqual([]);
});
