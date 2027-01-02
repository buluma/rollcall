/* global Request, URLSearchParams */
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { countParams, albumHref, personHref, READY_MADE } from '../web/src/lib/ready-made.js';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-ready-made-'));
const media = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = media;
const auth = require('../lib/auth');
const store = require('../lib/sqliteStore');
const indexer = require('../lib/faceIndexer');
const mediaMeta = require('../lib/mediaMeta');
const vaultStore = require('../lib/vaultStore');
const { createBunRouter } = require('../lib/bunRouter');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS, scanMediaDir } = require('../lib/mediaScanner');

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

// The collections that fill themselves (RC-199), through the router, stores and
// Vault that the server uses. Each one is an album gallery link, and is counted by the
// request behind that link.
const SECRET = 'ready-made-secret';
const MB = 1024 * 1024;
const seconds = (iso) => Date.parse(iso) / 1000;
const url = (rel) => vaultStore.urlFromRel(rel);

let people = [];
const routes = (options) =>
  createFaceRoutes({
    ...indexer,
    getPersons: () => people,
    routerFactory: createBunRouter,
    mediaDataDir: media,
    scanMediaDir,
    mediaExts: MEDIA_EXTS,
    facesBuildIndex: indexer.buildIndex,
    facesStatus: indexer.getStatus,
    vaultConfigured: true,
    vaultSessionSecret: SECRET,
    ...options,
  });
const router = routes({ watchPositions: store.watchPositions });

// Signed when it is used, as some tests are set in another year.
const unlocked = () => ({ cookie: `rollcall_vault_session=${auth.signSession(SECRET)}` });
const get = async (target, headers, on = router) => {
  const answer = await on.dispatch(new Request(`http://localhost${target}`, { headers }));
  return { status: answer.status, body: await answer.json() };
};
const list = (query, headers) => get(`/media-list?${new URLSearchParams(query)}`, headers);
const names = async (query, headers) =>
  (await list(query, headers)).body.files.map((file) => vaultStore.relFromUrl(file.url));
const hide = (rel) =>
  vaultStore.createItem({
    storageName: rel,
    originalName: rel,
    type: MEDIA_EXTS.get(path.extname(rel)),
    size: 1,
    sha256: rel,
  });

function add(rel, { createdAt = '2024-06-01T12:00:00Z', duration, size = 10 } = {}) {
  fs.writeFileSync(path.join(media, rel), '');
  // Takes no room on the disk, whatever its size.
  fs.truncateSync(path.join(media, rel), size);
  mediaMeta.setMediaMeta(rel, { createdAt: seconds(createdAt), duration });
}

beforeEach(() => {
  store.remove('vault');
  store.remove('media-meta');
  people = [];
  fs.rmSync(media, { recursive: true, force: true });
  fs.mkdirSync(media, { recursive: true });
});
afterEach(() => setSystemTime());

describe('unwatched videos', () => {
  const unwatched = { unwatched: '1' };

  beforeEach(() => {
    add('a.mp4', { duration: 6, createdAt: '2024-06-03T12:00:00Z' });
    add('b é.mp4', { duration: 600, createdAt: '2024-06-02T12:00:00Z' });
    add('photo.jpg');
    store.watchPositions.remove(['a.mp4', 'b é.mp4']);
  });

  test('are all videos that were not played to near their end', async () => {
    expect(await names(unwatched)).toEqual(['a.mp4', 'b é.mp4']);
    store.watchPositions.set('a.mp4', 3, 6);
    store.watchPositions.set('b é.mp4', 300, 600);
    expect(await names(unwatched)).toEqual(['a.mp4', 'b é.mp4']);
    store.watchPositions.set('b é.mp4', 590, 600);
    const { body } = await list(unwatched);
    expect(body.files.map((file) => file.url)).toEqual([url('a.mp4')]);
    expect([body.total, body.typeCounts]).toEqual([1, { image: 0, video: 1 }]);
  });

  test('can be narrowed to those of a minute or longer', async () => {
    add('minute.mp4', { duration: 60, createdAt: '2024-06-01T12:00:00Z' });
    expect(await names({ ...unwatched, minDuration: '60' })).toEqual(['b é.mp4', 'minute.mp4']);
  });

  test('leave out those in a locked Vault, and do not count them', async () => {
    hide('a.mp4');
    const { body } = await list(unwatched);
    expect(body.files.map((file) => file.url)).toEqual([url('b é.mp4')]);
    expect(body).toMatchObject({
      total: 1,
      vaultCounts: { vaulted: 0, unvaulted: 1 },
      typeCounts: { video: 1 },
    });
    expect(await names(unwatched, unlocked())).toEqual(['a.mp4', 'b é.mp4']);
  });

  test('say so when it is not known, and refuse other values', async () => {
    expect((await list({ unwatched: 'yes' })).status).toBe(400);
    const without = await get('/media-list?unwatched=1', undefined, routes());
    expect(without).toEqual({ status: 503, body: { error: 'watched_unavailable' } });
  });
});

describe('on this day', () => {
  const onThisDay = (timeZone = 'UTC') => ({ date: 'on-this-day', timeZone });

  test('shows the same day of earlier years, newest first', async () => {
    setSystemTime(new Date('2026-07-14T10:00:00Z'));
    add('last year.jpg', { createdAt: '2025-07-14T23:30:00Z' });
    add('long ago.mp4', { createdAt: '2019-07-14T00:10:00Z' });
    add('today.jpg', { createdAt: '2026-07-14T09:00:00Z' });
    add('day after.jpg', { createdAt: '2025-07-15T00:10:00Z' });
    add('other month.jpg', { createdAt: '2025-06-14T12:00:00Z' });
    fs.writeFileSync(path.join(media, 'undated.jpg'), '');
    expect(await names(onThisDay())).toEqual(['last year.jpg', 'long ago.mp4']);
  });

  test('uses the days of the viewer, also where the clock has changed since', async () => {
    // 01:30 on 15 January in Nairobi, still the 14th in New York.
    setSystemTime(new Date('2026-01-14T22:30:00Z'));
    add('14th.jpg', { createdAt: '2025-01-14T12:00:00Z' });
    add('15th.jpg', { createdAt: '2025-01-15T12:00:00Z' });
    expect(await names(onThisDay('Africa/Nairobi'))).toEqual(['15th.jpg']);
    expect(await names(onThisDay('America/New_York'))).toEqual(['14th.jpg']);

    // The clock went forward on 8 March 2026, and on 9 March the year before. An
    // offset from today would put this one on the 9th.
    setSystemTime(new Date('2026-03-08T16:00:00Z'));
    add('late.jpg', { createdAt: '2025-03-09T04:30:00Z' });
    expect(await names(onThisDay('America/New_York'))).toEqual(['late.jpg']);
  });

  test('shows 29 February on the 28th in years without one', async () => {
    add('28th.jpg', { createdAt: '2023-02-28T12:00:00Z' });
    add('29th.jpg', { createdAt: '2020-02-29T12:00:00Z' });
    const on = (day) => {
      setSystemTime(new Date(`${day}T12:00:00Z`));
      return names(onThisDay());
    };
    expect(await on('2027-02-28')).toEqual(['28th.jpg', '29th.jpg']);
    expect(await on('2027-03-01')).toEqual([]);
    expect(await on('2028-02-28')).toEqual(['28th.jpg']);
    expect(await on('2028-02-29')).toEqual(['29th.jpg']);
  });

  test('refuses an unknown time zone, and falls back to that of the server', async () => {
    expect((await list(onThisDay('Mars/Olympus'))).status).toBe(400);
    setSystemTime(new Date('2026-07-14T12:00:00Z'));
    add('last year.jpg', { createdAt: '2025-07-14T12:00:00Z' });
    expect(await names({ date: 'on-this-day' })).toEqual(
      await names(onThisDay(Intl.DateTimeFormat().resolvedOptions().timeZone)),
    );
  });

  test('can be kept as a smart album, counted in the same time zone', async () => {
    setSystemTime(new Date('2026-01-14T22:30:00Z'));
    add('15th.jpg', { createdAt: '2025-01-15T12:00:00Z' });
    const { id, filters } = indexer.saveCollection('Back then', { date: 'on-this-day' });
    expect(filters.date).toBe('on-this-day');
    const count = async (timeZone) =>
      (await get(`/collections?withCounts=1&timeZone=${timeZone}`)).body.counts[id];
    expect(await count('Africa/Nairobi')).toBe(1);
    expect(await count('America/New_York')).toBe(0);
    indexer.deleteSavedCollection(id);
  });
});

describe('frequently appearing people', () => {
  const frequent = async (headers) => (await get('/frequent-people', headers)).body.people;
  const person = (id, rels, rest) => ({
    id,
    name: id,
    faceUrl: `/faces/${id}.jpg`,
    mediaUrls: rels.map(url),
    count: 99,
    ...rest,
  });
  const files = (prefix, count) =>
    Array.from({ length: count }, (_, index) => {
      add(`${prefix}${index}.jpg`);
      return `${prefix}${index}.jpg`;
    });

  test('are those in the most files that are there, with the number the Library shows', async () => {
    const some = files('some', 5);
    const most = files('most', 7);
    people = [
      person('some', some),
      person('most', [...most, 'deleted.jpg']),
      person('few', files('few', 4)),
    ];
    expect(await frequent()).toEqual([
      { id: 'most', name: 'most', faceUrl: '/faces/most.jpg', count: 7 },
      { id: 'some', name: 'some', faceUrl: '/faces/some.jpg', count: 5 },
    ]);
    const { body } = await list({ gallery: '1', vault: 'unvaulted', person: 'most' });
    expect(body.total).toBe(7);
  });

  test('are at most twelve, in a fixed order when they are in as many files', async () => {
    const shared = files('shared', 5);
    people = Array.from({ length: 14 }, (_, index) =>
      person(`p${String.fromCharCode(110 - index)}`, shared),
    );
    const ids = (await frequent()).map(({ id }) => id);
    expect(ids).toEqual([...'abcdefghijkl'].map((letter) => `p${letter}`));
  });

  test('counts and opens captured Vault files before indexing without double counting', async () => {
    const rels = files('captured', 5);
    people = [person('author', rels.slice(0, 4))];
    vaultStore.setPersonMembership('author', 'author', [], true, ['author']);
    for (const storageName of rels)
      vaultStore.captureAuthoredMedia({ storageName, type: 'image' }, 'author');
    const query = 'gallery=1&albumBrowse=1&person=author';
    expect(await frequent()).toEqual([]);
    expect(await names(query)).toEqual([]);
    expect(await frequent(unlocked())).toMatchObject([{ id: 'author', count: 5 }]);
    const { body } = await list(query, unlocked());
    expect(body.files.map((file) => file.url).sort()).toEqual(rels.map(url));
    expect(body.files.find((file) => file.url === url(rels[4])).people).toMatchObject([
      { id: 'author' },
    ]);
  });

  test('include Vault files and people only while unlocked', async () => {
    const mixed = files('mixed', 7);
    const hidden = files('hidden', 9);
    const nearly = files('nearly', 6);
    const moved = files('moved', 8);
    for (const rel of [mixed[0], mixed[1], ...hidden, nearly[0], nearly[1]]) hide(rel);
    people = [
      person('mixed', mixed),
      person('hidden', hidden),
      person('nearly', nearly),
      person('moved', moved),
    ];
    // Moved to the Vault as a person, with files that are still in the Library.
    vaultStore.setPersonMembership('moved', 'moved', [], true);
    // Nobody can tell which of their files the cover came from, so it stays hidden.
    const mixedOnly = { id: 'mixed', name: 'mixed', faceUrl: null, count: 5 };
    expect(await frequent()).toEqual([mixedOnly]);
    expect((await frequent(unlocked())).map(({ id, count }) => [id, count])).toEqual([
      ['hidden', 9],
      ['moved', 8],
      ['mixed', 7],
      ['nearly', 6],
    ]);
    const query = 'gallery=1&albumBrowse=1&person=moved';
    expect(await names(query)).toEqual([]);
    expect(await names(query, unlocked())).toHaveLength(8);
  });
});

describe('the collections', () => {
  const byId = (id) => READY_MADE.find((item) => item.id === id);
  const count = async (id, headers) => {
    const { body } = await get(`/media-list?${countParams(byId(id).filters)}`, headers);
    return [body.total, body.files[0] ? vaultStore.relFromUrl(body.files[0].url) : null];
  };

  test('count visible files and use visible covers', async () => {
    const lastYear = new Date();
    lastYear.setMonth(lastYear.getMonth(), Math.min(lastYear.getDate(), 28));
    setSystemTime(lastYear);
    lastYear.setFullYear(lastYear.getFullYear() - 1);
    add('big.mp4', { size: 10 * MB, duration: 20 });
    add('bigger.jpg', { size: 11 * MB });
    add('biggest.mp4', { size: 90 * MB, duration: 999, createdAt: lastYear.toISOString() });
    add('nearly.mp4', { size: 10 * MB - 1, duration: 179.9 });
    add('long.mp4', { duration: 180 });
    add('back then.jpg', { createdAt: lastYear.toISOString() });
    store.watchPositions.remove(['big.mp4', 'biggest.mp4', 'nearly.mp4', 'long.mp4']);
    hide('biggest.mp4');
    expect(await count('largest')).toEqual([2, 'bigger.jpg']);
    expect(await count('long')).toEqual([1, 'long.mp4']);
    expect(await count('on-this-day')).toEqual([1, 'back then.jpg']);
    expect((await count('unwatched'))[0]).toBe(3);
    expect(await count('largest', unlocked())).toEqual([3, 'biggest.mp4']);
    expect((await count('long', unlocked()))[0]).toBe(2);
    expect((await count('on-this-day', unlocked()))[0]).toBe(2);
    expect((await count('unwatched', unlocked()))[0]).toBe(4);
  });

  test('open in the album gallery with the filters they are counted by', () => {
    expect(READY_MADE.map(({ filters }) => albumHref(filters))).toEqual([
      '/albums/browse?unwatched=1',
      '/albums/browse?date=on-this-day',
      '/albums/browse?minMb=10&sort=size-desc',
      '/albums/browse?minSec=180',
    ]);
    expect(personHref('p 1')).toBe('/albums/browse?person=p+1');
  });

  test('are empty in an empty library', async () => {
    for (const { id } of READY_MADE) expect(await count(id)).toEqual([0, null]);
  });
});
