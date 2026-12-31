/* global Request */
// Rollcall moving the oldest Hentai-Park recordings to the Vault trash when they
// fill the Vault (RC-183). They are in no backup, so whatever is unclear must
// keep the video. Sizes are small here: the marks are passed in as bytes.
import { Database } from 'bun:sqlite';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-recordings-'));
const media = path.join(data, 'media');
const trash = path.join(data, '.vault-trash');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = media;
const auth = require('../lib/auth');
const config = require('../lib/config');
const indexer = require('../lib/faceIndexer');
const logger = require('../lib/logger');
const mediaMeta = require('../lib/mediaMeta');
const store = require('../lib/sqliteStore');
const vaultStore = require('../lib/vaultStore');
const { createBunRouter, staticDirectory } = require('../lib/bunRouter');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { createMediaDeletion } = require('../lib/mediaDeletion');
const { MEDIA_EXTS, scanMediaDir } = require('../lib/mediaScanner');
const {
  cleanupAge,
  cleanupMarks,
  copyChat,
  createRecordingCleanup,
  planCleanup,
  startAgeLimit,
} = require('../lib/recordingCleanup');
const { createVaultTrashCleanup } = require('../lib/vaultTrashCleanup');

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 29) / 1000;
const SIZE = 1000;
// Ten recordings are allowed, and a cleanup leaves seven.
const MARKS = { startBytes: 10 * SIZE, stopBytes: 7 * SIZE };
const SECRET = 'test-secret';

const db = new Database(path.join(data, 'rollcall.sqlite'));
let logs;
let spies;
let alerts;
let alertWorks;
let busy;
let queue;
let photos;

const at = (seconds) => setSystemTime(new Date(seconds * 1000));
const url = (name) => `/media-files/${name}`;

// What a started server has: only the database and the files carry over.
function start({ marks = MARKS, between = () => {}, ...options } = {}) {
  return createRecordingCleanup({
    marks,
    mediaDir: media,
    deletion: createMediaDeletion(media, indexer.deleteMediaFiles),
    getFavorites: indexer.getFavorites,
    photos,
    isBusy: () => busy,
    alert: async (message) => {
      alerts.push(message);
      return alertWorks;
    },
    pause: async () => between(),
    ...options,
  });
}

function routes(options = {}) {
  const router = createFaceRoutes({
    ...indexer,
    mediaDataDir: media,
    scanMediaDir,
    mediaExts: MEDIA_EXTS,
    facesBuildIndex: async () => ({ ok: true }),
    facesStatus: indexer.getStatus,
    routerFactory: createBunRouter,
    staticFactory: staticDirectory,
    ...options,
  });
  return async function send(method, target, body, headers = {}) {
    const response = await router.dispatch(
      new Request(`http://localhost${target}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body && JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
}

beforeEach(() => {
  for (const namespace of [
    ...['vault', 'media-meta', 'face-index', 'face-corrections', 'excluded-video-ids'],
    ...['vault-trash-cleanup', 'recording-cleanup', 'recording-cleanup-kept', 'recording-age'],
  ])
    store.remove(namespace);
  for (const { id } of store.momentAlbums.listAlbums()) store.momentAlbums.deleteAlbum(id);
  for (const dir of [media, trash]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(media);
  indexer._private.saveIndex({ lastIndexed: 1 });
  config.VAULT_TRASH_PHOTOS = 6;
  at(NOW);
  alerts = [];
  alertWorks = true;
  busy = false;
  queue = { isBusy: false, unsaved: [] };
  photos = { waiting: () => queue, tick: mock(async () => {}) };
  logs = [];
  spies = ['info', 'warn', 'error'].map((level) =>
    spyOn(logger, level).mockImplementation((message) => logs.push(`${level} ${message}`)),
  );
});
afterEach(() => {
  spies.forEach((spy) => spy.mockRestore());
  // Whatever happened, no log or alert may name a file.
  expect(JSON.stringify([logs, alerts])).not.toMatch(/hp-|secret|\.mp4|\.jpg|vault_/);
});
afterAll(() => {
  setSystemTime();
  db.close();
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const hex = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 10);
/** The name Hentai-Park gives a part of a recording. */
const hp = (n, { part = 1, ext = 'mp4' } = {}) =>
  `hp-secret_room.${n}-${hex(`task ${n}`)}-000${part}-${n}.${ext}`;
/** The name such a file gets on disk. */
const stored = (originalName) => originalName.replace(/(\.\w+)$/, '-secret$1');

function add(originalName, { size = SIZE, addedAt = NOW - 60 * DAY, type = 'video' } = {}) {
  const name = stored(originalName);
  fs.writeFileSync(path.join(media, name), crypto.randomBytes(size));
  const { id } = vaultStore.createItem({
    storageName: name,
    originalName,
    type,
    size,
    sha256: name,
  });
  change({ id }, { uploadedAt: addedAt });
  mediaMeta.recordImport(name, { method: 'upload', originalName }, { createdAt: addedAt });
  return { id, name };
}
/** This many recordings, one per day. The first is the oldest, but not the first that was added. */
const addMany = (count) =>
  Array.from({ length: count }, (_, i) => count - i)
    .map((n) => add(hp(n), { addedAt: NOW - 60 * DAY + n * DAY }))
    .reverse();
const record = ({ id }) => store.get('vault').items[id];
function change({ id }, fields) {
  const vault = store.get('vault');
  Object.assign(vault.items[id], fields);
  store.set('vault', vault);
}
const inTrash = (file) =>
  Boolean(record(file)?.deletedAt) &&
  !fs.existsSync(path.join(media, file.name)) &&
  fs.existsSync(path.join(trash, record(file).trashName));
const isKept = (file) =>
  record(file).deletedAt === null && fs.existsSync(path.join(media, file.name));
/** The positions of the files that are in the trash; all others must be untouched. */
const gone = (files) =>
  files.flatMap((file, i) => {
    if (inTrash(file)) return [i];
    expect(isKept(file)).toBe(true);
    return [];
  });
const restore = ({ id }) => vaultStore.restore(media, id);
function deleteByHand(...files) {
  return routes()('DELETE', '/batch', { urls: files.map(({ name }) => url(name)) });
}

test('is off by default, and stays off with a clear reason for bad settings', () => {
  const warn = mock();
  const on = { hasTrashCleanup: true, hasTrashPhotos: true, logger: { warn } };
  const marks = (start, stop, options) => cleanupMarks({ start, stop, ...on, ...options });
  expect([marks(), marks('', '')]).toEqual([null, null]);
  expect(warn).not.toHaveBeenCalled();

  // GB as the app shows it.
  expect(marks('100', '90')).toEqual({ startBytes: 100 * 1024 ** 3, stopBytes: 90 * 1024 ** 3 });
  expect(marks('1.5', '1')).toEqual({ startBytes: 1.5 * 1024 ** 3, stopBytes: 1024 ** 3 });
  expect(warn).not.toHaveBeenCalled();

  const reason = (...args) => {
    warn.mockClear();
    expect(marks(...args)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    return warn.mock.calls[0][0];
  };
  for (const [first, stop] of [
    ...[
      ['100', ''],
      ['', '90'],
      ['100 GB', '90'],
    ],
    ...[
      ['0', '0'],
      ['-1', '-2'],
      ['100', 'x'],
      ['Infinity', '90'],
      ['100', '0'],
    ],
  ])
    expect(reason(first, stop)).toMatch(/both.* above 0/);
  for (const stop of ['100', '101']) expect(reason('100', stop)).toMatch(/must be below/);
  // Without the others it would only fill the trash, or delete without photos.
  expect(reason('100', '90', { hasTrashCleanup: false })).toContain('ROLLCALL_VAULT_TRASH_CLEANUP');
  expect(reason('100', '90', { hasTrashPhotos: false })).toContain('ROLLCALL_VAULT_TRASH_PHOTOS');
});

test('does nothing up to the start mark, then removes the oldest down to the stop mark', async () => {
  const files = addMany(10);
  await start().tick();
  expect(gone(files)).toEqual([]);
  expect([logs, photos.tick.mock.calls]).toEqual([[], []]);

  files.push(add(hp(11), { size: 1, addedAt: NOW - DAY }));
  await start().tick();
  // 10,001 bytes; four must go, as three leave 7,001.
  expect(gone(files)).toEqual([0, 1, 2, 3]);
  expect(logs).toEqual([
    'info Moved 4 recordings (0.0 GB) to the Vault trash; 0.0 GB of recordings are left in the Vault',
  ]);
  // Their last day starts at once.
  expect(photos.tick).toHaveBeenCalledTimes(1);
  expect(alerts).toEqual([]);

  await start().tick();
  expect(gone(files)).toHaveLength(4);
});

test('uses the size of the files, and goes by when they were added, not by their date', async () => {
  const files = addMany(11);
  change(files[10], { size: 1 });
  mediaMeta.setMediaMeta(files[10].name, { createdAt: 1 });
  await start().tick();
  expect(gone(files)).toEqual([0, 1, 2, 3]);
});

test('removes nothing when there is no index to tell the favourites', async () => {
  const files = addMany(10);
  store.remove('face-index');
  await start().tick();
  expect(alerts).toEqual([]);
  files.push(add(hp(11), { addedAt: NOW - DAY }));
  await start().tick();
  await start().tick();
  expect(gone(files)).toEqual([]);
  expect(alerts).toHaveLength(1);
  expect(logs[0]).toBe('error Cleanup of old recordings failed: NO_FACE_INDEX');
});

test('counts favourites in the total but never removes one', async () => {
  const files = addMany(11);
  for (const i of [0, 2]) indexer.toggleFavorite(url(files[i].name));
  await start().tick();
  expect(gone(files)).toEqual([1, 3, 4, 5]);
  expect(indexer.getFavorites()).toHaveLength(2);
});

test('keeps a video that becomes a favourite while the cleanup runs', async () => {
  const files = addMany(20);
  let moves = 0;
  const between = () => {
    if (moves++) return;
    // The next one in line, and the last that would have gone.
    const next = files.findIndex(isKept);
    for (const i of [next, 12]) indexer.toggleFavorite(url(files[i].name));
  };
  await start({ between }).tick();
  expect(moves).toBeGreaterThan(1);
  expect(gone(files)).toHaveLength(13);
  expect(
    indexer
      .getFavorites()
      .every((favorite) =>
        fs.existsSync(path.join(data, favorite.replace('/media-files/', 'media/'))),
      ),
  ).toBe(true);
  expect(isKept(files[12])).toBe(true);
});

test('never touches or counts anything that is not clearly a recording from Hentai-Park', async () => {
  const id = hex('task');
  const others = [
    ...['secret.mp4', `hp-${id}-0001-1.mp4`, `hp-secret-${id}.mp4`, `hp-secret-${id}-0001.mp4`],
    ...[`hp-secret-${id}-1-1.mp4`, `hp-secret-${id}-0001-x.mp4`, `hp-secret-${id}-0001-1-2.mp4`],
    ...[`hp-secret-${id.slice(1)}-0001-1.mp4`, `hp-secret-${id}0-0001-1.mp4`],
    ...['hp-secret-ABCDEF0123-0001-1.mp4', `HP-secret-${id}-0001-1.mp4`],
    ...[`my hp-secret-${id}-0001-1.mp4`, `hp-se cret-${id}-0001-1.mp4`],
    ...[`hp-secret-${id}-0001-1.mp4.mp4`, `hp-secret-${id}-0001-1.jpg.mp4`],
  ].map((name) => add(name, { size: 5 * SIZE, addedAt: NOW - 300 * DAY }));
  // A photo, and records whose name and type disagree.
  others.push(add(hp(40, { ext: 'jpg' }), { size: 5 * SIZE, type: 'image' }));
  others.push(add(hp(41, { ext: 'jpg' }), { size: 5 * SIZE }));
  others.push(add(hp(42), { size: 5 * SIZE, type: 'image' }));
  // Moved to the Library, where a delete would be for good.
  const released = add(hp(43), { size: 20 * SIZE });
  vaultStore.releaseFiles([released.name]);
  fs.writeFileSync(path.join(media, hp(44)), crypto.randomBytes(20 * SIZE));

  const files = addMany(10);
  await start().tick();
  expect(gone(files)).toEqual([]);
  files.push(add(hp(11), { addedAt: NOW - DAY }));
  await start().tick();
  expect(gone(files)).toEqual([0, 1, 2, 3]);
  expect(gone(others)).toEqual([]);
  for (const name of [released.name, hp(44)])
    expect(fs.existsSync(path.join(media, name))).toBe(true);
});

test('counts parts of one recording as videos of their own, also as other kinds of file', async () => {
  const files = [
    add(hp(1), { size: 4 * SIZE }),
    add(hp(1, { part: 2, ext: 'webm' }), { size: 4 * SIZE, addedAt: NOW - 50 * DAY }),
    add(hp(2), { size: 4 * SIZE, addedAt: NOW - 40 * DAY }),
  ];
  await start().tick();
  expect(gone(files)).toEqual([0, 1]);
});

test('keeps videos whose time in the Vault makes no sense, or whose file is gone', async () => {
  const odd = [undefined, null, 0, NOW + DAY, NOW * 1000, String(NOW), NOW - 0.5].map(
    (addedAt, i) => {
      const file = add(hp(20 + i), { size: 1 });
      change(file, { uploadedAt: addedAt });
      return file;
    },
  );
  const lost = add(hp(30), { size: 50 * SIZE });
  fs.rmSync(path.join(media, lost.name));
  const files = addMany(10);
  await start().tick();
  // The odd ones count, the missing one takes no space.
  expect(gone(files)).toEqual([0, 1, 2, 3]);
  expect(gone(odd)).toEqual([]);
  expect(record(lost).deletedAt).toBeNull();
});

/** Every row of the database, and every file, without what only says when. */
function everything() {
  const tables = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map(({ name }) => [name, db.query(`SELECT * FROM "${name}" ORDER BY 1, 2`).all()]);
  const files = fs
    .readdirSync(data, { recursive: true })
    .filter((name) => !name.includes('sqlite'));
  return { tables, files: files.sort() };
}
function snapshot() {
  const { tables } = everything();
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-recordings-copy-'));
  for (const name of ['media', '.rollcall'])
    fs.cpSync(path.join(data, name), path.join(copy, name), { recursive: true });
  return function goBack() {
    db.exec('PRAGMA busy_timeout = 5000');
    db.transaction(() => {
      for (const [name] of tables) db.exec(`DELETE FROM "${name}"`);
      for (const [name, rows] of tables)
        for (const row of rows)
          db.query(
            `INSERT INTO "${name}" VALUES (${Object.keys(row)
              .map(() => '?')
              .join(', ')})`,
          ).run(...Object.values(row));
    }).immediate();
    for (const name of ['media', '.rollcall', '.vault-trash', '.media-thumbs'])
      fs.rmSync(path.join(data, name), { recursive: true, force: true });
    fs.cpSync(copy, data, { recursive: true });
    fs.rmSync(copy, { recursive: true, force: true });
  };
}

test('leaves the same behind as a delete by hand, except the shorter keep time', async () => {
  const files = addMany(11);
  const face = (id, { name }, personId, axis) => ({
    ...{ id, mediaUrl: url(name), personId, qualityScore: 1, frameSec: 1 },
    ...{ x: 1, y: 1, w: 9, h: 9, embedding: Object.assign(new Array(512).fill(0), { [axis]: 1 }) },
    cropUrl: `/api/media/face/${id}.jpg`,
  });
  // Ann stays with one file less; Bob has no other file.
  const faces = [
    face('f1', files[0], 'ann', 0),
    face('f2', files[1], 'bob', 1),
    face('f3', files[9], 'ann', 2),
  ];
  fs.mkdirSync(indexer.FACES_DIR, { recursive: true });
  for (const { id } of [...faces, { id: 'ann' }, { id: 'bob' }])
    fs.writeFileSync(path.join(indexer.FACES_DIR, `${id}.jpg`), id);
  const person = (id, ...own) => ({
    ...{ id, name: id, mediaUrls: own.map(({ name }) => url(name)), faceCount: own.length },
    ...{ centroid: null, jid: null, pinnedCoverFaceId: 'f1' },
  });
  indexer._private.saveIndex({
    faces,
    persons: [person('ann', files[0], files[9]), person('bob', files[1])],
    indexed: files.map(({ name }) => crypto.createHash('sha1').update(name).digest('hex')),
    indexedUrls: files.map(({ name }) => url(name)),
    favorites: [url(files[8].name)],
    favoritePersons: ['bob'],
    lastIndexed: 1234,
  });
  // An album keeps its entry, marked as missing, and does not protect the video.
  const album = store.momentAlbums.createAlbum('Album');
  store.momentAlbums.addEntry(album.id, { mediaUrl: url(files[1].name), start: 0, end: 1 });
  store.set('album-covers', url(files[2].name), 'tag');
  mediaMeta.setMediaMeta(files[0].name, {
    ...{ authorHandle: '@demo.room', sourceUrl: 'https://www.tiktok.com/@demo.room/video/123' },
    coverUrl: '/api/media/media-thumbs/cover.jpg',
  });
  fs.mkdirSync(mediaMeta.THUMBS_DIR, { recursive: true });
  fs.writeFileSync(path.join(mediaMeta.THUMBS_DIR, 'cover.jpg'), 'cover');

  const goBack = snapshot();
  expect((await deleteByHand(...files.slice(0, 4))).body.trashed).toBe(4);
  const byHand = everything();
  goBack();
  fs.mkdirSync(mediaMeta.THUMBS_DIR, { recursive: true });
  fs.writeFileSync(path.join(mediaMeta.THUMBS_DIR, 'cover.jpg'), 'cover');
  expect(gone(files)).toEqual([]);
  await start().tick();
  expect(gone(files)).toEqual([0, 1, 2, 3]);

  for (const file of files.slice(0, 4)) {
    expect(record(file).trashRule).toEqual({ reason: 'recordings', keepDays: 1 });
    change(file, { trashRule: undefined });
  }
  expect(everything()).toEqual(byHand);
  expect(record(files[0]).source.authorHandle).toBe('@demo.room');
  expect(indexer.getPersons().map(({ id }) => id)).toEqual(['ann']);
  expect(mediaMeta.getExcludedVideoIds()).toEqual(['123']);
});

test('its files are kept for a day and files trashed by hand for 7, on every path', async () => {
  const files = addMany(11);
  const byHand = add(hp(50), { size: 1, addedAt: NOW - DAY });
  await deleteByHand(byHand);
  await start().tick();
  const [auto] = files;
  const listed = (file) => vaultStore.listTrash().items.find(({ id }) => id === file.id);
  expect(listed(auto)).toMatchObject({ expiresAt: NOW + DAY, reason: 'recordings' });
  expect(listed(byHand).expiresAt).toBe(NOW + 7 * DAY);
  expect(listed(byHand)).not.toHaveProperty('reason');
  expect(vaultStore.listTrash().keepDays).toBe(7);

  // Photos are due on the last day, which is at once for the first kind.
  const due = (days) => {
    const last = NOW + days * DAY;
    return vaultStore.trashedVideos(last - 6 * DAY, last + DAY).map(({ id }) => id);
  };
  expect(due(0)).toContain(auto.id);
  expect(due(0)).not.toContain(byHand.id);
  expect(due(6)).toContain(byHand.id);

  for (const { id, deletedAt } of vaultStore.trashedVideos(NOW + DAY))
    vaultStore.setTrashPhotos({ id, deletedAt }, { done: true });
  const script = (...args) =>
    spawnSync(process.execPath, ['scripts/prune-vault-trash.js', ...args], {
      cwd: path.join(import.meta.dir, '..'),
      env: { ...process.env, ROLLCALL_VAULT_TRASH_PHOTOS: '6', ROLLCALL_VAULT_TRASH_DAYS: '' },
    }).stdout.toString();
  // The script has the real clock.
  setSystemTime();
  const old = Math.floor(Date.now() / 1000) - 2 * DAY;
  at(NOW);
  for (const file of [auto, byHand]) {
    change(file, { uploadedAt: old - DAY, deletedAt: old });
    vaultStore.setTrashPhotos({ id: file.id, deletedAt: old }, { done: true });
  }
  for (const file of files.slice(1, 4)) vaultStore.deleteFromTrash([file.id]);
  expect(script()).toContain(
    'Of them, 1 was moved there by Rollcall to free space, which it keeps for less time.',
  );
  // An age that is asked for counts for every file.
  expect(script('--older-than-days', '3')).toContain('Dry run: 0 deleted item(s)');

  const cleanup = createVaultTrashCleanup({ keepDays: 7, alert: null });
  for (const file of [auto, byHand]) change(file, { uploadedAt: NOW - DAY, deletedAt: NOW });
  for (const file of [auto, byHand])
    vaultStore.setTrashPhotos({ id: file.id, deletedAt: NOW }, { done: true });
  const check = async (from, to) => {
    for (let hour = from; hour <= to; hour++) await cleanup.tick(NOW + hour * HOUR);
  };
  // The wait of 12 hours after that stays.
  await check(0, 35);
  expect(inTrash(auto)).toBe(true);
  await check(36, 48);
  expect(record(auto)).toBeUndefined();
  expect(fs.readdirSync(trash)).toHaveLength(1);
  await check(49, 7 * 24 + 11);
  expect(inTrash(byHand)).toBe(true);
  await check(7 * 24 + 12, 8 * 24);
  expect(record(byHand)).toBeUndefined();
});

test('switching photos off later does not let its files go without them', async () => {
  const files = addMany(11);
  await start().tick();
  const byHand = add(hp(50), { size: 1, addedAt: NOW - DAY });
  await deleteByHand(byHand);
  config.VAULT_TRASH_PHOTOS = 0;
  const cleanup = createVaultTrashCleanup({ keepDays: 7, alert: null });
  for (let hour = 0; hour < 9 * 24; hour++) await cleanup.tick(NOW + hour * HOUR);
  expect(record(byHand)).toBeUndefined();
  expect(gone(files)).toEqual([0, 1, 2, 3]);
  expect(vaultStore.deleteFromTrash([files[0].id]).done).toEqual([files[0].id]);
});

test('a video it removed gets the normal keep time when it is deleted by hand later', async () => {
  const files = addMany(11);
  await start().tick();
  restore(files[0]);
  expect(record(files[0])).not.toHaveProperty('trashRule');
  await deleteByHand(files[0]);
  // Also when an older version, which does not know about it, restored it.
  change(files[1], { deletedAt: null, trashName: null });
  fs.writeFileSync(path.join(media, files[1].name), 'back');
  await deleteByHand(files[1]);
  const { items } = vaultStore.listTrash();
  for (const { id } of files.slice(0, 2))
    expect(items.find((item) => item.id === id).expiresAt).toBe(NOW + 7 * DAY);
});

test('does not take a restored video again for 30 days, but counts it', async () => {
  const files = addMany(11);
  await start().tick();
  for (const file of files.slice(0, 2)) restore(file);
  // Also one that someone had deleted by hand.
  await deleteByHand(files[4]);
  restore(files[4]);
  files.push(add(hp(12)), add(hp(13)));
  at(NOW + HOUR);
  await start().tick();
  // 11 again, so four go: the oldest that were not restored.
  expect(gone(files)).toEqual([2, 3, 5, 6, 11, 12]);

  for (let n = 14; n < 18; n++) files.push(add(hp(n), { addedAt: NOW }));
  at(NOW + 30 * DAY - 1);
  await start().tick();
  expect([0, 1, 4].filter((i) => inTrash(files[i]))).toEqual([]);
  for (let n = 18; n < 22; n++) files.push(add(hp(n), { addedAt: NOW }));
  at(NOW + 30 * DAY);
  await start().tick();
  expect([0, 1, 4].filter((i) => inTrash(files[i]))).toEqual([0, 1, 4]);
});

test('a restart in the middle goes on to the stop mark and not below it', async () => {
  const files = addMany(29);
  // Well below the start mark, and above the stop mark, it is never heard of again.
  await new Promise((stopped) => {
    const between = () => files.filter(isKept).length === 9 && new Promise(stopped);
    void start({ between }).tick();
  });
  const before = gone(files);
  expect(before).toHaveLength(20);

  // Other marks ask for something else, so they start over.
  await start({ marks: { startBytes: 11 * SIZE, stopBytes: SIZE } }).tick();
  expect(gone(files)).toEqual(before);
  store.set('recording-cleanup', MARKS, 'run');
  await start().tick();
  expect(gone(files)).toEqual(Array.from({ length: 22 }, (_, i) => i));
  await start().tick();
  expect(gone(files)).toHaveLength(22);
  // Finished, so the next run waits for the start mark again.
  files.push(...[31, 32, 33].map((n) => add(hp(n), { addedAt: NOW - DAY })));
  await start().tick();
  expect(gone(files)).toHaveLength(22);
});

test('works in small batches with a pause after each', async () => {
  const files = addMany(40);
  const counts = [0];
  await start({ between: () => counts.push(gone(files).length) }).tick();
  expect(counts.at(-1)).toBe(33);
  const steps = counts.slice(1).map((count, i) => count - counts[i]);
  expect(Math.max(...steps)).toBeLessThanOrEqual(5);
});

test('puts a video back whose removal was cut off, and then removes it properly', async () => {
  const files = addMany(11);
  const [cut, whole] = files;
  // Killed after the file had left, before the Vault knew.
  const { trashPath } = vaultStore.prepareDelete(media, url(cut.name));
  indexer.deleteMediaFile(url(cut.name));
  expect(fs.existsSync(path.join(media, cut.name))).toBe(false);
  // Killed before the file had left: nothing to repair.
  vaultStore.prepareDelete(media, url(whole.name));
  busy = true;
  await start().tick();
  expect(fs.existsSync(path.join(media, cut.name))).toBe(false);
  busy = false;
  await start({ marks: { startBytes: 11 * SIZE, stopBytes: 7 * SIZE } }).tick();
  expect(gone(files)).toEqual([]);
  expect(fs.existsSync(trashPath)).toBe(false);
  await start().tick();
  expect(gone(files)).toEqual([0, 1, 2, 3]);
});

test.each([
  ['a scan, face grouping, import or upload', () => (busy = true)],
  ['a photo set or import that waits for its turn', () => (queue.isBusy = true)],
])('waits for %s, also between batches', async (_, begin) => {
  const files = addMany(30);
  begin();
  await start().tick();
  expect(gone(files)).toEqual([]);
  busy = queue.isBusy = false;
  await start({ between: begin }).tick();
  const { length } = gone(files);
  expect(length).toBeGreaterThan(0);
  expect(length).toBeLessThanOrEqual(5);
  // What has gone already needs its photos meanwhile.
  expect(photos.tick).toHaveBeenCalledTimes(1);
  busy = queue.isBusy = false;
  await start().tick();
  expect(gone(files)).toHaveLength(23);
});

test('leaves a video alone while photos from it wait to be saved', async () => {
  const files = addMany(11);
  queue.unsaved = [url(files[1].name)];
  await start().tick();
  expect(gone(files)).toEqual([0, 2, 3, 4]);
});

test('stops with one alert when only favourites are left', async () => {
  const files = addMany(11);
  for (const { name } of files.slice(1)) indexer.toggleFavorite(url(name));
  const server = start();
  alertWorks = false;
  await server.tick();
  expect(gone(files)).toEqual([0]);
  const alert = {
    title: 'Rollcall: Vault recordings still take too much space',
    body: 'Recordings take 0.0 GB of the Vault, more than the stop mark of 0.0 GB, but none of the 10 left may be removed (10 favourites). New ones are removed soon after they arrive.',
  };
  expect(alerts).toEqual([alert]);
  // An alert that did not arrive is sent again, one that did is not.
  alertWorks = true;
  files.push(add(hp(12), { addedAt: NOW - DAY }));
  await server.tick();
  expect(gone(files)).toEqual([0, 11]);
  expect(alerts).toEqual([alert, alert]);
  files.push(add(hp(13), { addedAt: NOW - DAY }));
  await start().tick();
  await start().tick();
  expect(gone(files)).toEqual([0, 11, 12]);
  expect(alerts).toHaveLength(2);

  // Solved, so the next time is a new problem.
  for (const { name } of files.slice(1, 6)) indexer.toggleFavorite(url(name));
  await start().tick();
  for (const { name } of files.slice(1, 6)) indexer.toggleFavorite(url(name));
  files.push(add(hp(14), { addedAt: NOW - DAY }));
  await start().tick();
  expect(alerts).toHaveLength(3);
});

test('a video that cannot be moved stays, the others go, and it alerts once', async () => {
  const files = addMany(11);
  // rmSync refuses the folder in the place of its recovery copy.
  const inTheWay = path.join(trash, `${files[1].id}-${files[1].name}`);
  fs.mkdirSync(inTheWay, { recursive: true });
  await start().tick();
  expect(isKept(files[1])).toBe(true);
  expect(files.flatMap((file, i) => (i !== 1 && inTrash(file) ? [i] : []))).toEqual([0, 2, 3, 4]);
  expect(alerts).toEqual([
    {
      title: 'Rollcall: Vault recordings not cleaned up',
      body: "1 recording could not be moved to the Vault trash. It stays in the Vault and Rollcall tries again. See Rollcall's log.",
    },
  ]);
  expect(logs[0]).toMatch(/^error 1 recording could not be moved to the Vault trash \(\w+\)$/);
  for (let n = 20; n < 26; n++) files.push(add(hp(n), { addedAt: NOW - DAY }));
  await start().tick();
  expect(alerts).toHaveLength(1);
  fs.rmdirSync(inTheWay);
  for (let n = 26; n < 32; n++) files.push(add(hp(n), { addedAt: NOW - DAY }));
  await start().tick();
  expect(inTrash(files[1])).toBe(true);
});

test('stops when nothing can be moved, instead of trying every video', async () => {
  const files = addMany(30);
  const deleteMediaFiles = mock((urls) => ({
    ok: true,
    results: urls.map((item) => ({ url: item, ok: false, status: 500, error: 'EROFS: secret' })),
  }));
  await start({ deletion: createMediaDeletion(media, deleteMediaFiles) }).tick();
  expect(deleteMediaFiles).toHaveBeenCalledTimes(1);
  expect(gone(files)).toEqual([]);
  expect(fs.readdirSync(trash)).toEqual([]);
  expect(alerts).toHaveLength(1);
});

test('a database error alerts once, loses nothing and is made up for', async () => {
  const files = addMany(11);
  const failing = spyOn(store, 'transaction').mockImplementation(() => {
    throw Object.assign(new Error('disk I/O error: secret'), { code: 'SQLITE_IOERR' });
  });
  await start().tick();
  await start().tick();
  failing.mockRestore();
  expect(alerts).toEqual([
    {
      title: 'Rollcall: Vault recordings not cleaned up',
      body: "The cleanup of old recordings stopped with an error. Rollcall tries again. See Rollcall's log.",
    },
  ]);
  expect(logs[0]).toBe('error Cleanup of old recordings failed: SQLITE_IOERR');
  // Every video is in the Vault or can be put back.
  await start().tick();
  expect(gone(files)).toEqual([0, 1, 2, 3]);
  expect(alerts).toHaveLength(1);
});

test('never deletes for good: a file the Vault does not hold is left alone', async () => {
  const files = addMany(11);
  // As when it leaves the Vault between the choice and the move.
  const finder = spyOn(vaultStore, 'activeFinder').mockImplementation(
    () => (name) => (name === files[0].name ? null : vaultStore.findByRel(name)),
  );
  await start().tick();
  finder.mockRestore();
  expect(isKept(files[0])).toBe(true);
  expect(gone(files)).toEqual([1, 2, 3, 4]);
  expect(alerts).toHaveLength(1);
});

test('shows nothing while the Vault is locked, and hides its notes when it is not', async () => {
  const files = addMany(11);
  await start().tick();
  restore(files[0]);
  const send = routes({ vaultConfigured: true, vaultSessionSecret: SECRET });
  for (const target of ['/vault/trash', '/vault/trash?summary=true', '/vault/items?deleted=true'])
    expect(await send('GET', target)).toMatchObject({ status: 403 });
  expect(JSON.stringify((await send('GET', '/media-list')).body)).not.toContain('secret');

  const Cookie = `rollcall_vault_session=${auth.signSession(SECRET)}`;
  const items = async (query = '') =>
    (await send('GET', `/vault/items${query}`, undefined, { Cookie })).body.items;
  for (const item of [...(await items('?deleted=true')), ...(await items())])
    for (const field of ['trashRule', 'restoredAt']) expect(item).not.toHaveProperty(field);
  const { body } = await send('GET', '/vault/trash', undefined, { Cookie });
  expect(body.items.map(({ reason }) => reason)).toEqual(Array(3).fill('recordings'));
});

test('two checks at once do the work once', async () => {
  const files = addMany(20);
  const server = start();
  await Promise.all([server.tick(), server.tick()]);
  expect(gone(files)).toHaveLength(13);
});

test('the dry run prints totals of the same choice and changes nothing', async () => {
  const files = addMany(12);
  indexer.toggleFavorite(url(files[0].name));
  indexer.toggleFavorite(url(files[11].name));
  add(`hp-secret-${hex('x')}-1.mp4`);
  // Hentai-Park sent photos of the second one; those of the third are in the trash.
  for (const [n, deleted] of [
    [2, false],
    [3, true],
  ]) {
    const photo = add(`secret-${n}.jpg`, { type: 'image' });
    mediaMeta.setMediaMeta(photo.name, {
      provenance: {
        method: 'photo-set',
        originalName: `hp-secret_room.${n}-${hex(`task ${n}`)}.mp4`,
      },
    });
    if (deleted) await deleteByHand(photo);
  }
  const run = (args, env = {}) =>
    spawnSync(process.execPath, ['scripts/recording-cleanup-report.js', ...args], {
      cwd: path.join(import.meta.dir, '..'),
      env: {
        ...process.env,
        ROLLCALL_VAULT_RECORDINGS_START_GB: '',
        ROLLCALL_VAULT_RECORDINGS_STOP_GB: '',
        ...env,
      },
    });
  const gb = (bytes) => String(bytes / 1024 ** 3);
  const args = ['--start-gb', gb(MARKS.startBytes), '--stop-gb', gb(MARKS.stopBytes)];
  const before = everything();
  const { stdout, stderr, status } = run(args);
  expect([stderr.toString(), status]).toEqual(['', 0]);
  expect(everything()).toEqual(before);
  const output = stdout.toString();
  expect(output).not.toMatch(/hp-|secret|vault_/);
  expect(output.split('\n').filter(Boolean)).toEqual([
    'Recordings from Hentai-Park in the Vault: 12 videos, 0.0 GB.',
    'Favourites among them, which always stay: 2 videos, 0.0 GB.',
    'Left out because their name starts like one but is not clearly one: 1 video.',
    'Would be moved to the Vault trash: 5 videos, 0.0 GB, added from 2026-11-01 to 2026-11-05.',
    'Of those, still without photos in the Vault: 4 videos.',
    'Would be left: 7 videos, 0.0 GB.',
    'Dry run: nothing was changed.',
  ]);

  // From the settings, once those are there, and none below the start mark.
  const settings = {
    ROLLCALL_VAULT_RECORDINGS_START_GB: '1',
    ROLLCALL_VAULT_RECORDINGS_STOP_GB: '0.5',
  };
  expect(run([], settings).stdout.toString()).toContain('Would be moved to the Vault trash: none.');
  for (const bad of [[], ['--start-gb', '1', '--stop-gb', '2'], ['--what'], ['x']])
    expect(run(bad).status).toBe(2);

  await start().tick();
  expect(gone(files)).toEqual([1, 2, 3, 4, 5]);
});

test('planCleanup says what a run in progress still has to do', () => {
  addMany(9);
  const plan = () =>
    planCleanup({ mediaDir: media, marks: MARKS, favorites: [], unsaved: [], now: NOW });
  expect(plan().remove).toEqual([]);
  store.set('recording-cleanup', MARKS, 'run');
  expect(plan().remove).toHaveLength(2);
});

describe('by age', () => {
  const LIMIT = { seconds: 48 * HOUR, since: NOW - 10 * DAY };
  const aged = (n, hours, options) => add(hp(n), { addedAt: NOW - hours * HOUR, ...options });

  test('is off by default, and stays off with a clear reason for bad settings', () => {
    const warn = mock();
    const age = (hours, options) =>
      cleanupAge({
        hours,
        hasTrashCleanup: true,
        hasTrashPhotos: true,
        logger: { warn },
        ...options,
      });
    expect([age(), age(''), age('48')]).toEqual([null, null, 48 * HOUR]);
    expect(warn).not.toHaveBeenCalled();
    for (const bad of ['0', '-1', '1.5', '48h', 'Infinity']) expect(age(bad)).toBeNull();
    expect(age('48', { hasTrashCleanup: false })).toBeNull();
    expect(age('48', { hasTrashPhotos: false })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(7);
  });

  test('a chat that cannot get copies is told apart from none', () => {
    const warn = mock();
    const chat = (value, hasTelegram = true) =>
      copyChat({ chat: value, hasTelegram, logger: { warn } });
    expect([chat(), chat('')]).toEqual([undefined, undefined]);
    expect([chat('me'), chat('-5308'), chat('@some_chat')]).toEqual(['me', '-5308', '@some_chat']);
    expect(warn).not.toHaveBeenCalled();
    expect([chat('HP'), chat('me', false)]).toEqual([null, null]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('counts from when it was switched on, also after a restart, and starts over after off', () => {
    expect(startAgeLimit(null, NOW)).toBeNull();
    expect(startAgeLimit(100, NOW)).toEqual({ seconds: 100, since: NOW });
    expect(startAgeLimit(50, NOW + DAY)).toEqual({ seconds: 50, since: NOW });
    startAgeLimit(null, NOW + DAY);
    expect(startAgeLimit(100, NOW + 2 * DAY).since).toBe(NOW + 2 * DAY);
    // Switched on with a clock that was ahead.
    expect(startAgeLimit(100, NOW).since).toBe(NOW);
  });

  test('takes what is no favourite after its hours, without any size mark', async () => {
    const files = [aged(1, 49), aged(2, 48), aged(3, 47), aged(4, 60), aged(5, 1)];
    indexer.toggleFavorite(url(files[3].name));
    await start({ marks: null, ageLimit: LIMIT }).tick();
    expect(gone(files)).toEqual([0, 1]);
    expect(record(files[0]).trashRule).toEqual({ reason: 'recordings', keepDays: 1 });
    expect(store.get('recording-cleanup', 'run')).toBeUndefined();
    expect(alerts).toEqual([]);

    at(NOW + HOUR);
    await start({ marks: null, ageLimit: LIMIT }).tick();
    expect(gone(files)).toEqual([0, 1, 2]);
  });

  test('leaves those from before it was switched on, restored ones and ones in review', async () => {
    const old = aged(1, 11 * 24);
    const restored = aged(2, 72);
    const unsaved = aged(3, 72);
    const other = add('holiday.mp4', { addedAt: NOW - 3 * DAY });
    change(restored, { restoredAt: NOW - DAY });
    queue = { isBusy: false, unsaved: [url(unsaved.name)] };
    await start({ marks: null, ageLimit: LIMIT }).tick();
    expect(gone([old, restored, unsaved, other])).toEqual([]);
  });

  test('works with the size marks: those past their age go first and count', async () => {
    // Twelve are too many, but not without the two that are past their age.
    const before = Array.from({ length: 10 }, (_, n) => aged(n, 20 * 24 - n));
    const files = [...before, aged(20, 50), aged(21, 49)];
    await start({ ageLimit: LIMIT }).tick();
    expect(gone(files)).toEqual([10, 11]);
    // One more is, so the oldest go too, down to seven.
    files.push(aged(30, 50), aged(31, 1));
    await start({ ageLimit: LIMIT }).tick();
    expect(gone(files)).toEqual([0, 1, 2, 3, 10, 11, 12]);
  });

  test('the dry run counts what is past the age and what is exempt, and starts nothing', () => {
    aged(1, 72);
    aged(2, 1);
    const run = () =>
      spawnSync(process.execPath, ['scripts/recording-cleanup-report.js', '--hours', '48'], {
        cwd: path.join(import.meta.dir, '..'),
        env: {
          ...process.env,
          ROLLCALL_VAULT_RECORDINGS_START_GB: '',
          ROLLCALL_VAULT_RECORDINGS_STOP_GB: '',
        },
      }).stdout.toString();
    // The script has the real clock.
    setSystemTime();
    const real = Math.floor(Date.now() / 1000);
    at(NOW);
    const [first, second] = Object.keys(store.get('vault').items);
    change({ id: first }, { uploadedAt: real - 3 * DAY });
    change({ id: second }, { uploadedAt: real - HOUR });
    const off = run();
    expect(off).toContain('Would be moved to the Vault trash: none.');
    expect(off).toContain('for more than 48 hours and no favourite: 1 video,');
    expect(off).toContain('so left to the size marks: 1 video,');
    expect(off).toContain('Added in the last 7 days, to see what to expect: 2 videos,');
    expect(store.get('recording-age', 'since')).toBeUndefined();
    store.set('recording-age', real - 4 * DAY, 'since');
    const on = run();
    expect(on).toContain('Would be moved to the Vault trash: 1 video,');
    expect(on).toContain('so left to the size marks: 0 videos,');
    expect(on).not.toMatch(/hp-|secret|vault_/);
  });
});
