/* global Buffer, Request, setTimeout */
// Photos saved from a trashed Vault video before it is deleted for good
// (RC-182). The trash holds the only copy, so whatever is unclear must keep the
// video. The picker is stubbed; photoSetPicker.test.js covers it.
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-trash-photos-'));
const media = path.join(data, 'media');
const trash = path.join(data, '.vault-trash');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = media;
const sharp = require('sharp');
const auth = require('../lib/auth');
const config = require('../lib/config');
const logger = require('../lib/logger');
const mediaMeta = require('../lib/mediaMeta');
const store = require('../lib/sqliteStore');
const vaultStore = require('../lib/vaultStore');
const { createBunRouter, staticDirectory } = require('../lib/bunRouter');
const { hashImageFile } = require('../lib/dedupScanner');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS, scanMediaDir } = require('../lib/mediaScanner');
const { signature } = require('../lib/similarShots');
const { createTrashPhotos } = require('../lib/trashPhotos');
const { createVaultTrashCleanup } = require('../lib/vaultTrashCleanup');

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
// When every video below was deleted, and when its last day starts.
const DELETED = Date.UTC(2026, 11, 1) / 1000;
const LAST_DAY = DELETED + 6 * DAY;
const SECRET = 'test-secret';

let now;
let pictures;
let pick;
let scanned;
let alerts;
let alertWorks;
let logs;
let spies;
let running;
let server;

/** A picture unlike any other seed's: blocks of random greys. */
function picture(seed) {
  let state = seed * 7919 + 1;
  const next = () => (state = (state * 48271) % 2147483647);
  const raw = Buffer.from(Array.from({ length: 12 * 16 }, () => next() % 256));
  return sharp(raw, { raw: { width: 12, height: 16, channels: 1 } })
    .resize(360, 480, { kernel: 'cubic' })
    .jpeg()
    .toBuffer();
}
beforeAll(async () => {
  pictures = await Promise.all(Array.from({ length: 20 }, (_, i) => picture(i + 1)));
});

/** A picker that answers with these pictures, each at its own second. */
const picking = (...images) =>
  async function (video, outDir, { onProgress }) {
    onProgress({ done: 1, total: 1 });
    const photos = images.map((image, i) => {
      const file = path.join(outDir, `${i}.jpg`);
      fs.writeFileSync(file, image);
      return { path: file, sec: i + 0.5 };
    });
    return { photos };
  };
const unreadable = () => Object.assign(new Error('ffprobe failed: secret'), { unreadable: true });

// What a started server has: only the database and the files carry over.
function start({ keepDays = 7, isBusy, ...routes } = {}) {
  const photos = createTrashPhotos({
    count: 6,
    keepDays,
    isBusy,
    mediaDir: media,
    pickPhotos: (...args) => pick(...args),
    alert: async (message) => {
      alerts.push(message);
      return alertWorks;
    },
    clock: () => now,
  });
  const run = async (video) => {
    running++;
    try {
      await photos.run(video);
    } finally {
      running--;
    }
  };
  const router = createFaceRoutes({
    mediaDataDir: media,
    scanMediaDir,
    mediaExts: MEDIA_EXTS,
    facesBuildIndex: async (files) => {
      scanned.push(...files);
      return { ok: true };
    },
    facesStatus: () => ({ running: false }),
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
    pickPhotos: (...args) => pick(...args),
    trashPhotos: { ...photos, run },
    routerFactory: createBunRouter,
    staticFactory: staticDirectory,
    ...routes,
  });
  return {
    async send(method, target, body, headers = {}) {
      const response = await router.dispatch(
        new Request(`http://localhost${target}`, {
          method,
          headers: { 'Content-Type': 'application/json', ...headers },
          body: body && JSON.stringify(body),
        }),
      );
      return { status: response.status, body: await response.json() };
    },
    tick: () => photos.tick(),
    waiting: () => photos.waiting(),
    /** The regular check, and all work that follows from it. */
    async check(at = now) {
      now = at;
      await photos.tick();
      await idle();
    },
  };
}
async function until(check) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('did not happen');
}
async function idle() {
  await until(() => !running);
  await new Promise((resolve) => setTimeout(resolve, 5));
  if (running) await idle();
}

beforeEach(() => {
  for (const namespace of [
    ...['vault', 'media-meta', 'similar-shots-hashes'],
    ...['vault-trash-cleanup', 'vault-trash-photos'],
  ])
    store.remove(namespace);
  for (const dir of [media, trash]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(media);
  config.VAULT_TRASH_PHOTOS = 6;
  now = LAST_DAY;
  running = 0;
  scanned = [];
  alerts = [];
  alertWorks = true;
  pick = spyOn({ pick: picking(...pictures.slice(0, 3)) }, 'pick');
  logs = [];
  spies = ['info', 'warn', 'error'].map((level) =>
    spyOn(logger, level).mockImplementation((message) => logs.push(`${level} ${message}`)),
  );
  server = start();
});
afterEach(() => {
  spies.forEach((spy) => spy.mockRestore());
  // Whatever happened, no log or alert may name a file.
  expect(JSON.stringify([logs, alerts])).not.toMatch(/secret|\.mp4|\.jpg|vault_/);
});
afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const record = ({ id }) => store.get('vault').items[id];
function change({ id }, fields) {
  const vault = store.get('vault');
  Object.assign(vault.items[id], fields);
  store.set('vault', vault);
}
/** Moves a Vault file to the trash, as the delete routes do. */
function toTrash(name, deletedAt = DELETED) {
  const prepared = vaultStore.prepareDelete(media, `/media-files/${name}`);
  vaultStore.completeDeletes([prepared]);
  fs.rmSync(path.join(media, name));
  mediaMeta.deleteMediaMetas([name]);
  change(prepared.item, { uploadedAt: DELETED - DAY, deletedAt });
  return { id: prepared.item.id, copy: prepared.trashPath };
}
function add(name, { bytes = `bytes of ${name}`, type = 'video', handle = null } = {}) {
  fs.writeFileSync(path.join(media, name), bytes);
  vaultStore.createItem({
    storageName: name,
    originalName: `my ${name}`,
    type,
    size: bytes.length,
    sha256: name,
  });
  mediaMeta.recordImport(
    name,
    { method: 'upload', sourceUrl: 'https://demo.invalid/v/1', sourceAccount: handle },
    { author: 'Dancer', authorHandle: handle },
  );
}
function trashed(name = 'secret.mp4', { deletedAt, ...file } = {}) {
  add(name, file);
  return toTrash(name, deletedAt);
}
const isWhole = (file) => fs.existsSync(file.copy) && Boolean(record(file));
const isDone = (file) => record(file)?.trashPhotos?.done === true;
/** The photos on disk, all of which must belong to the Vault. */
function saved(prefix = 'secret-') {
  const names = fs.readdirSync(media).filter((name) => name.startsWith(prefix));
  for (const name of names) expect(vaultStore.isVaulted(name)).toBe(true);
  return names.sort();
}
const inVault = () => vaultStore.list().map(({ storageName }) => storageName);
/** Runs the cleanup every hour until well after its own 12 hour wait. */
async function clean(from) {
  const cleanup = createVaultTrashCleanup({ keepDays: 7, alert: null });
  for (let hour = 0; hour <= 13; hour++) await cleanup.tick(from + hour * HOUR);
}
/** Puts a picture in the Library and, as a similar shots scan does, its hash in the cache. */
async function inLibrary(name, bytes, { hashed = true } = {}) {
  const file = path.join(media, name);
  fs.writeFileSync(file, bytes);
  if (!hashed) return;
  const root = fs.realpathSync(media);
  store.set(
    'similar-shots-hashes',
    {
      ...store.get('similar-shots-hashes', root),
      [name]: { hash: await hashImageFile(file), signature: signature(fs.statSync(file)) },
    },
    root,
  );
}

test('is off unless a number of photos is set, and 6 is the most', () => {
  const setting = (value) =>
    spawnSync(process.execPath, ['-e', `console.log(require('./lib/config').VAULT_TRASH_PHOTOS)`], {
      cwd: path.join(import.meta.dir, '..'),
      env: { PATH: process.env.PATH, ROLLCALL_VAULT_TRASH_PHOTOS: value },
    })
      .stdout.toString()
      .trim();
  expect(['', '0', '4', '6', '20'].map(setting)).toEqual(['0', '0', '4', '6', '6']);
  // Someone wanted photos, so null keeps videos rather than counting as off.
  expect(['six', '-1'].map(setting)).toEqual(['null', 'null']);
});

test('while off, the cleanup deletes videos as before; an unreadable setting keeps them', async () => {
  const [video, image] = [trashed(), trashed('secret.jpg', { type: 'image' })];
  config.VAULT_TRASH_PHOTOS = null;
  await clean(DELETED + 7 * DAY);
  expect([video, image].map(isWhole)).toEqual([true, false]);
  config.VAULT_TRASH_PHOTOS = 0;
  await clean(DELETED + 8 * DAY);
  expect(isWhole(video)).toBe(false);
});

test('starts on the last day, not before, and saves like an import', async () => {
  const video = trashed('secret.mp4', { handle: '@demo.room' });
  await server.check(LAST_DAY - 1);
  expect(pick).not.toHaveBeenCalled();

  await server.check(LAST_DAY);
  expect(pick).toHaveBeenCalledTimes(1);
  expect(pick.mock.calls[0][0]).toBe(video.copy);
  expect(pick.mock.calls[0][2].count).toBe(6);
  expect(saved()).toHaveLength(3);
  const meta = mediaMeta.getMediaMeta(saved()[0]);
  expect(meta).toMatchObject({
    author: 'Dancer',
    authorHandle: '@demo.room',
    createdAt: LAST_DAY,
    provenance: {
      method: 'photo-set',
      originalName: 'secret.mp4',
      sourceUrl: 'https://demo.invalid/v/1',
      sourceAccount: '@demo.room',
    },
  });
  expect(meta).not.toHaveProperty('inboxReviewedAt');
  expect(scanned.map(({ url }) => url).sort()).toEqual(saved().map(vaultStore.urlFromRel));
  expect(scanned[0]).toMatchObject({ sourceHandle: '@demo.room', vaultId: expect.any(String) });
  expect(isWhole(video) && isDone(video)).toBe(true);
  expect(logs).toEqual(['info Saved 3 photos from a trashed Vault video']);

  // Once per video, also after a restart and past the keep time.
  await server.check(LAST_DAY + HOUR);
  await start().check(LAST_DAY + 3 * DAY);
  expect(pick).toHaveBeenCalledTimes(1);
});

test('with a keep time of one day it starts right away, and late for older videos', async () => {
  const [recent, old] = [
    trashed('secret.mp4', { deletedAt: LAST_DAY }),
    trashed('secret2.mp4', { deletedAt: DELETED - 90 * DAY }),
  ];
  change(old, { uploadedAt: DELETED - 100 * DAY });
  await start({ keepDays: 1 }).check(LAST_DAY);
  expect([recent, old].every(isDone)).toBe(true);
});

test('leaves alone trashed photos and videos the cleanup would never delete', async () => {
  trashed('secret.jpg', { type: 'image' });
  trashed('secret2.mp4', { deletedAt: LAST_DAY * 1000 });
  fs.rmSync(trashed('secret3.mp4').copy);
  await server.check();
  expect(pick).not.toHaveBeenCalled();
});

test('saves 6 photos at most', async () => {
  pick.mockImplementation(picking(...pictures.slice(0, 9)));
  trashed();
  await server.check();
  expect(saved()).toHaveLength(6);
});

test('leaves out what the Library or the Vault already has', async () => {
  const copy = await sharp(pictures[1]).resize(720).jpeg({ quality: 60 }).toBuffer();
  // The same bytes count without a stored hash, a nearly identical picture only with one.
  await inLibrary('exact.jpg', pictures[0], { hashed: false });
  await inLibrary('near.jpg', copy);
  await inLibrary('unknown.jpg', await sharp(pictures[2]).jpeg({ quality: 60 }).toBuffer(), {
    hashed: false,
  });
  // Neither counts: one is in the trash, and the other changed since its hash was stored.
  await inLibrary('deleted.jpg', pictures[3]);
  fs.rmSync(path.join(media, 'deleted.jpg'));
  trashed('deleted.jpg', { type: 'image', bytes: pictures[3] });
  await inLibrary('changed.jpg', pictures[4]);
  fs.writeFileSync(path.join(media, 'changed.jpg'), pictures[10]);
  pick.mockImplementation(picking(...pictures.slice(0, 5)));
  const video = trashed();
  await server.check();
  expect(saved().map((name) => name.split('-')[1])).toEqual(['2.50s', '3.50s', '4.50s']);
  expect(isDone(video)).toBe(true);
});

test('leaves out repeats among the photos themselves', async () => {
  const again = await sharp(pictures[0]).jpeg({ quality: 50 }).toBuffer();
  pick.mockImplementation(picking(pictures[0], again, pictures[0], pictures[1]));
  trashed();
  await server.check();
  expect(saved().map((name) => name.split('-')[1])).toEqual(['0.50s', '3.50s']);
});

test('compares with earlier photos of the same video, which need no stored hash', async () => {
  add('secret.mp4');
  add('earlier.jpg', {
    type: 'image',
    bytes: await sharp(pictures[0]).jpeg({ quality: 60 }).toBuffer(),
  });
  mediaMeta.setMediaMeta('earlier.jpg', {
    provenance: { method: 'photo-set', originalName: 'secret.mp4' },
  });
  toTrash('secret.mp4');
  await server.check();
  expect(saved()).toHaveLength(2);
});

test('saves nothing when all are duplicates or nothing was found, and is done', async () => {
  for (const i of [0, 1, 2]) await inLibrary(`${i}.jpg`, pictures[i]);
  const video = trashed();
  pick.mockImplementationOnce(picking());
  const empty = trashed('secret2.mp4', { deletedAt: DELETED - 1 });
  await server.check();
  expect([video, empty].map(isDone)).toEqual([true, true]);
  expect(saved('secret')).toEqual([]);
  expect(scanned).toEqual([]);
  await clean(DELETED + 7 * DAY);
  expect([video, empty].map(isWhole)).toEqual([false, false]);
});

test('a sidecar that is away delays the video, with growing waits and one alert', async () => {
  pick.mockRejectedValue(new Error('person detection failed: fetch failed for secret'));
  const [first, second] = [trashed(), trashed('secret2.mp4')];
  const from = LAST_DAY;
  // One failure ends the round, since the next video would fail the same way.
  await server.check(from);
  expect(pick).toHaveBeenCalledTimes(1);
  await server.check(from + HOUR);
  expect(new Set(pick.mock.calls.map(([file]) => file))).toEqual(
    new Set([first.copy, second.copy]),
  );
  const tries = () => pick.mock.calls.filter(([file]) => file === first.copy).length;
  // Restarted before every check.
  const triedAt = [];
  for (let hour = 2; hour <= 71; hour++) {
    const before = tries();
    await start().check(from + hour * HOUR);
    if (tries() > before) triedAt.push(hour);
  }
  const waits = triedAt.map((hour, i) => hour - (triedAt[i - 1] ?? 0));
  expect(waits).toEqual([...waits].sort((a, b) => a - b));
  expect(waits.at(-1)).toBeGreaterThanOrEqual(16);
  expect(alerts).toEqual([
    {
      title: 'Rollcall: photos of trashed videos not saved',
      body: "2 videos are past their keep time but stay in the Vault trash, because their photos could not be saved. Rollcall tries again later. See Rollcall's log.",
    },
  ]);
  await clean(from + 72 * HOUR);
  expect([first, second].every(isWhole)).toBe(true);

  pick.mockImplementation(picking(pictures[0]));
  for (let hour = 86; hour < 110; hour++) await server.check(from + hour * HOUR);
  expect([first, second].every(isDone)).toBe(true);
  expect(alerts).toHaveLength(1);
  // Solved, so the next problem is a new one.
  pick.mockRejectedValue(new Error('fetch failed'));
  trashed('secret3.mp4');
  await server.check(from + 111 * HOUR);
  await server.check(from + 112 * HOUR);
  expect(alerts).toHaveLength(2);
});

test('no alert before the keep time is over, and an undelivered one is sent again', async () => {
  pick.mockRejectedValue(new Error('fetch failed'));
  trashed();
  await server.check(LAST_DAY);
  await server.check(LAST_DAY + 23 * HOUR);
  expect(alerts).toEqual([]);
  alertWorks = false;
  await server.check(LAST_DAY + 24 * HOUR);
  await server.check(LAST_DAY + 25 * HOUR);
  expect(alerts).toHaveLength(2);
});

test('a video that cannot be read is given up on after some tries and kept', async () => {
  pick.mockRejectedValue(unreadable());
  const broken = trashed();
  const other = trashed('secret2.mp4');
  pick.mockImplementation((file, ...rest) =>
    file === broken.copy ? Promise.reject(unreadable()) : picking(pictures[0])(file, ...rest),
  );
  // It says nothing about the other videos.
  await server.check();
  expect(isDone(other)).toBe(true);
  for (let hour = 1; hour < 90; hour++) await server.check(LAST_DAY + hour * HOUR);
  expect(pick.mock.calls.filter(([file]) => file === broken.copy)).toHaveLength(5);
  expect(alerts.map(({ body }) => body)).toEqual([
    "1 video is past its keep time but stays in the Vault trash, because its photos could not be saved. 1 cannot be read: restore it or delete it on the Vault trash page. See Rollcall's log.",
  ]);
  await clean(LAST_DAY + 90 * HOUR);
  expect(isWhole(broken)).toBe(true);
  expect(isWhole(other)).toBe(false);

  // By hand it still goes at once.
  expect(
    (await server.send('POST', '/vault/trash/delete', { ids: [broken.id] })).body.done,
  ).toEqual([broken.id]);
  expect(isWhole(broken)).toBe(false);
});

test('a save that fails halfway leaves nothing behind and is tried again', async () => {
  const video = trashed();
  const { renameSync } = fs;
  let calls = 0;
  const spy = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(from).endsWith('.partial') && ++calls === 2)
      throw Object.assign(new Error('disk full: secret'), { code: 'ENOSPC' });
    return renameSync(from, to);
  });
  await server.check();
  spy.mockRestore();
  expect([fs.readdirSync(media), inVault(), scanned]).toEqual([[], [], []]);
  expect(isWhole(video) && !isDone(video)).toBe(true);
  expect(logs).toEqual([expect.stringMatching(/^warn .*\(saving, ENOSPC\)/)]);
  await server.check(LAST_DAY + HOUR);
  expect(saved()).toHaveLength(3);
  expect(isDone(video)).toBe(true);
});

test('a restart between saving and remembering saves nothing twice', async () => {
  pick.mockImplementation(picking(...pictures.slice(0, 6)));
  const video = trashed();
  const spy = spyOn(vaultStore, 'setTrashPhotos').mockImplementation(() => {
    throw new Error('database is locked');
  });
  await server.check();
  spy.mockRestore();
  expect(saved()).toHaveLength(6);
  expect(isDone(video)).toBe(false);

  // Other photos this time still make 6 in total, and a record that has lost
  // its file is not a copy of the photo.
  fs.rmSync(path.join(media, saved()[0]));
  pick.mockImplementation(picking(pictures[0], ...pictures.slice(6, 11)));
  await start().check(LAST_DAY + HOUR);
  expect(saved()).toHaveLength(6);
  expect(saved()[0]).toContain('0.50s');
  expect(isDone(video)).toBe(true);
});

/** A picker that waits for finish(), so a test decides when each run ends. */
function heldPicker() {
  const runs = [];
  pick.mockImplementation(
    (file, outDir, { signal, onProgress }) =>
      new Promise((resolve, reject) => {
        const finish = async (...images) => {
          onProgress({ done: 1, total: 2 });
          // The picker only looks at the signal between two moments.
          if (signal.aborted) reject(signal.reason);
          else resolve(await picking(...images)(file, outDir, { onProgress: () => {} }));
        };
        runs.push({ file, signal, finish });
      }),
  );
  return runs;
}

test.each(['restore', 'delete'])('a %s during the work stops it and saves nothing', async (way) => {
  const video = trashed();
  const runs = heldPicker();
  await server.tick();
  const { body } = await server.send('POST', `/vault/trash/${way}`, { ids: [video.id] });
  expect(body.done).toEqual([video.id]);
  await runs[0].finish(pictures[0]);
  await idle();
  expect(runs[0].signal.aborted).toBe(true);
  expect(saved()).toEqual([]);
  expect(record(video)?.trashPhotos).toBeUndefined();
  await server.check(LAST_DAY + HOUR);
  expect(runs).toHaveLength(1);
});

test('stops too when the video leaves after the last moment was read', async () => {
  const video = trashed();
  pick.mockImplementation(async (...args) => {
    const result = await picking(pictures[0])(...args);
    vaultStore.deleteFromTrash([video.id]);
    return result;
  });
  await server.check();
  expect(saved()).toEqual([]);
  expect(logs).toEqual([]);
});

test('photo sets go first, and one that is started does not wait for a trashed video', async () => {
  for (const name of ['a.webm', 'b.webm']) fs.writeFileSync(path.join(media, name), name);
  const video = trashed();
  const runs = heldPicker();
  const names = () => runs.map(({ file }) => path.basename(file));
  const makeSet = (name) => server.send('POST', '/photo-sets', { url: `/media-files/${name}` });
  await makeSet('a.webm');
  await server.tick();
  await makeSet('b.webm');
  expect(names()).toEqual(['a.webm']);
  await runs[0].finish();
  await until(() => runs.length === 2);
  await runs[1].finish();
  await until(() => runs.length === 3);
  expect(runs[2].file).toBe(video.copy);

  const { sets } = (await server.send('GET', '/photo-sets/current')).body;
  await server.send('DELETE', `/photo-sets/${sets[0].id}`);
  await makeSet('a.webm');
  expect(runs[2].signal.aborted).toBe(true);
  // Never two at once: it starts when the other has stopped.
  expect(runs).toHaveLength(3);
  await runs[2].finish(pictures[0]);
  await until(() => runs.length === 4);
  expect(names()[3]).toBe('a.webm');
  await runs[3].finish();
  await until(() => runs.length === 5);
  await runs[4].finish(pictures[0]);
  await idle();
  // Being interrupted is no failure.
  expect(isDone(video)).toBe(true);
  expect(saved()).toHaveLength(1);
});

test('waits while other work runs that someone is waiting for', async () => {
  const video = trashed();
  let busy = true;
  server = start({ isBusy: () => busy });
  await server.check();
  expect(pick).not.toHaveBeenCalled();
  busy = false;
  await server.check(LAST_DAY + HOUR);
  expect(isDone(video)).toBe(true);
});

test('the cleanup waits for the photos of videos only', async () => {
  const [video, image] = [trashed(), trashed('secret.jpg', { type: 'image' })];
  await clean(DELETED + 7 * DAY);
  expect([video, image].map(isWhole)).toEqual([true, false]);
  // Waiting is no reason to write to the database every hour.
  const token = store.changeToken();
  await clean(DELETED + 8 * DAY);
  expect(store.changeToken()).toBe(token);
  await server.check(DELETED + 9 * DAY);
  // The photos alone delete nothing, and the cleanup keeps its own wait.
  expect(isWhole(video)).toBe(true);
  await createVaultTrashCleanup({ keepDays: 7, alert: null }).tick(DELETED + 9 * DAY);
  expect(isWhole(video)).toBe(true);
  await clean(DELETED + 9 * DAY);
  expect(isWhole(video)).toBe(false);
  expect(saved()).toHaveLength(3);
});

test('deleting by hand works at once and makes no photos', async () => {
  const video = trashed();
  const { body } = await server.send('POST', '/vault/trash/delete', { ids: [video.id] });
  expect(body).toEqual({ done: [video.id], failed: [] });
  await server.check();
  expect(isWhole(video)).toBe(false);
  expect(pick).not.toHaveBeenCalled();
});

test('shows nothing while the Vault is locked, and works all the same', async () => {
  server = start({ vaultConfigured: true, vaultSessionSecret: SECRET });
  const video = trashed();
  const runs = heldPicker();
  await server.tick();
  const seen = async () => [
    (await server.send('GET', '/photo-sets/current')).body,
    (await server.send('GET', '/media-list')).body.files,
    (await server.send('GET', '/vault/trash')).body,
    (await server.send('GET', `/photo-sets/import/${video.id}`)).status,
  ];
  const nothing = [{ sets: [] }, [], { error: 'Vault locked' }, 404];
  expect(await seen()).toEqual(nothing);
  await runs[0].finish(pictures[0]);
  await idle();
  expect(saved()).toHaveLength(1);
  expect(await seen()).toEqual(nothing);

  // Unlocked, neither the account nor the state of the photos leaves the server.
  const Cookie = `rollcall_vault_session=${auth.signSession(SECRET)}`;
  const listed = await server.send('GET', '/vault/items?deleted=true', undefined, { Cookie });
  expect(listed.body.items[0].id).toBe(video.id);
  for (const field of ['source', 'trashPhotos'])
    expect(listed.body.items[0]).not.toHaveProperty(field);
  const page = await server.send('GET', '/vault/trash?summary=true', undefined, { Cookie });
  expect(page.body.photos).toBe(6);
});

test('a database that cannot be read or written stops the round, not the server', async () => {
  const video = trashed();
  const get = spyOn(store, 'transaction').mockImplementation(() => {
    throw Object.assign(new Error('disk I/O error: secret'), { code: 'SQLITE_IOERR' });
  });
  pick.mockRejectedValue(new Error('fetch failed'));
  await server.check();
  get.mockRestore();
  expect(pick).toHaveBeenCalledTimes(1);
  const list = spyOn(vaultStore, 'trashedVideos').mockImplementation(() => {
    throw new Error('Cannot read durable storage: secret');
  });
  await server.check(LAST_DAY + HOUR);
  list.mockRestore();
  expect(pick).toHaveBeenCalledTimes(1);
  expect(logs.length).toBeGreaterThan(1);
  pick.mockImplementation(picking(pictures[0]));
  await server.check(LAST_DAY + 2 * HOUR);
  expect(isDone(video)).toBe(true);
});

test('counts anew when a restored video is trashed again', async () => {
  const video = trashed('secret.mp4', { handle: '@demo.room' });
  await server.check();
  expect(isDone(video)).toBe(true);
  await server.send('POST', '/vault/trash/restore', { ids: [video.id] });
  const again = toTrash('secret.mp4', LAST_DAY);
  // Its second time in the trash waits for photos of its own.
  await clean(LAST_DAY + 7 * DAY);
  expect(isWhole(again)).toBe(true);
  pick.mockImplementation(picking(pictures[0], pictures[7]));
  await server.check(LAST_DAY + 6 * DAY);
  // One is new, the other was saved the first time.
  expect(saved()).toHaveLength(4);
  // Restoring does not bring the metadata back, but the account is still known.
  for (const name of saved()) expect(mediaMeta.getMediaMeta(name).authorHandle).toBe('@demo.room');
  await clean(LAST_DAY + 7 * DAY);
  expect(isWhole(again)).toBe(false);
});

test('a delete goes through when the metadata cannot be read', async () => {
  add('secret.mp4', { handle: '@demo.room' });
  const spy = spyOn(mediaMeta, 'getSharedMediaMeta').mockImplementation(() => {
    throw new Error('Cannot read durable storage: secret');
  });
  const video = toTrash('secret.mp4');
  spy.mockRestore();
  expect(logs).toEqual(['warn Deleted Vault videos keep no account for later photos: Error']);
  await server.check();
  expect(isDone(video)).toBe(true);
  expect(mediaMeta.getMediaMeta(saved()[0])).not.toHaveProperty('authorHandle');
});

const HP = 'hp-secret_room-0123456789';
/** A trashed recording from Hentai-Park, as lib/recordingCleanup.js moves it there. */
function trashedRecording(name, { deletedAt = LAST_DAY, trashRule } = {}) {
  const file = trashed(`${name}-secret.mp4`, { deletedAt });
  change(file, { originalName: `${name}.mp4`, trashRule });
  return file;
}
/** A photo in the Vault from the set that Hentai-Park sent. */
function sentPhoto(name, originalName) {
  add(name, { type: 'image', bytes: pictures[19] });
  mediaMeta.setMediaMeta(name, { provenance: { method: 'photo-set', originalName } });
}

test('a video with a keep time of its own is due when its own last day starts', async () => {
  const trashRule = { reason: 'recordings', keepDays: 1 };
  const own = trashedRecording(`${HP}-0001-1`, { trashRule });
  const normal = trashed('secret2.mp4', { deletedAt: LAST_DAY });
  await server.check(LAST_DAY);
  expect([own, normal].map(isDone)).toEqual([true, false]);

  // And it is late after that day.
  pick.mockRejectedValue(new Error('fetch failed'));
  trashedRecording(`${HP}-0002-2`, { trashRule });
  await server.check(LAST_DAY + 23 * HOUR);
  expect(alerts).toEqual([]);
  await server.check(LAST_DAY + 25 * HOUR);
  expect(alerts).toHaveLength(1);
});

test('a recording whose photos Hentai-Park sent gets no others', async () => {
  sentPhoto('secret-photo.jpg', `${HP}.mp4`);
  // Every part of it, however it got into the trash.
  const parts = [
    trashedRecording(`${HP}-0001-1`, { trashRule: { reason: 'recordings', keepDays: 1 } }),
    trashedRecording(`${HP}-0002-2`, { deletedAt: DELETED }),
  ];
  const transaction = spyOn(store, 'transaction');
  await server.check();
  expect(pick).not.toHaveBeenCalled();
  expect(parts.map(isDone)).toEqual([true, true]);
  // Noted in one go, as there can be hundreds.
  expect(transaction).toHaveBeenCalledTimes(1);
  transaction.mockRestore();
  expect(saved('secret-photo')).toHaveLength(1);
  expect(logs).toEqual(['info 2 trashed Vault videos have photos in the Vault already']);
});

test('only photos of that recording that are still in the Vault count', async () => {
  // Of another recording, of one part only, in the trash, without a file, and
  // in the Library.
  sentPhoto('secret-1.jpg', 'hp-secret_room-9876543210.mp4');
  sentPhoto('secret-2.jpg', `${HP}-0001-1.mp4`);
  sentPhoto('secret-3.jpg', `${HP}.mp4`);
  toTrash('secret-3.jpg');
  sentPhoto('secret-4.jpg', `${HP}.mp4`);
  fs.rmSync(path.join(media, 'secret-4.jpg'));
  sentPhoto('secret-5.jpg', `${HP}.mp4`);
  vaultStore.releaseFiles(['secret-5.jpg']);
  // Uploaded as a picture, not picked from the video.
  sentPhoto('secret-6.jpg', `${HP}.mp4`);
  mediaMeta.setMediaMeta('secret-6.jpg', {
    provenance: { method: 'upload', originalName: `${HP}.mp4` },
  });
  const video = trashedRecording(`${HP}-0001-1`, { deletedAt: DELETED });
  await server.check();
  expect(pick).toHaveBeenCalledTimes(1);
  expect(isDone(video)).toBe(true);
});

test('works through hundreds of videos, and lets a photo set in between', async () => {
  const count = 200;
  pick.mockImplementation(picking());
  for (let n = 0; n < count; n++)
    trashedRecording(`hp-secret-${String(n).padStart(10, '0')}-0001-${n}`, {
      trashRule: { reason: 'recordings', keepDays: 1 },
    });
  fs.writeFileSync(path.join(media, 'a.webm'), 'a');
  const order = [];
  pick.mockImplementation(async (file, outDir, options) => {
    order.push(path.basename(file));
    if (order.length === 50)
      await server.send('POST', '/photo-sets', { url: '/media-files/a.webm' });
    if (options.signal?.aborted) throw options.signal.reason;
    return { photos: [] };
  });
  await server.check();
  expect(order.indexOf('a.webm')).toBe(50);
  // The one that was interrupted started over.
  expect(order).toHaveLength(count + 2);
  expect(Object.values(store.get('vault').items).every(({ trashPhotos }) => trashPhotos.done)).toBe(
    true,
  );
});

test('tells what waits in the queue, for whoever wants to move videos', async () => {
  expect(createTrashPhotos({}).waiting()).toEqual({ isBusy: true, unsaved: [] });
  fs.writeFileSync(path.join(media, 'a.webm'), 'a');
  expect(server.waiting()).toEqual({ isBusy: false, unsaved: [] });
  const runs = heldPicker();
  await server.send('POST', '/photo-sets', { url: '/media-files/a.webm' });
  expect(server.waiting()).toEqual({ isBusy: true, unsaved: [] });
  await runs[0].finish(pictures[0]);
  await until(() => !server.waiting().isBusy);
  expect(server.waiting().unsaved).toEqual(['/media-files/a.webm']);
  // Trashed videos wait for nobody.
  trashed();
  await server.tick();
  expect(runs).toHaveLength(2);
  expect(server.waiting().isBusy).toBe(false);
  await runs[1].finish();
  await idle();
});

// Photo sets that someone makes of a trashed video to review by hand.
const trashUrl = ({ id }) => `/api/media/vault/trash/${id}`;
const makeSetOf = (video, headers) =>
  server.send('POST', '/photo-sets', { url: trashUrl(video) }, headers);
const setOf = async (video) =>
  (await server.send('GET', `/photo-sets?url=${encodeURIComponent(trashUrl(video))}`)).body.set;
async function readySetOf(video) {
  expect((await makeSetOf(video)).status).toBe(202);
  return finishedSetOf(video);
}
async function finishedSetOf(video) {
  let set;
  do {
    await new Promise((resolve) => setTimeout(resolve, 2));
    set = await setOf(video);
  } while (['queued', 'running'].includes(set.state));
  return set;
}

test('a trashed video can have a photo set, saved to the Vault while it stays there', async () => {
  const video = trashed('secret.mp4', { handle: '@demo.room' });
  const set = await readySetOf(video);
  expect(set).toMatchObject({ state: 'ready' });
  expect(pick.mock.calls[0][0]).toBe(video.copy);
  // Nothing is saved before it was reviewed.
  expect(saved()).toEqual([]);
  expect((await server.send('GET', '/photo-sets/current')).body.sets).toEqual([
    expect.objectContaining({ url: trashUrl(video), name: 'my secret.mp4', photoCount: 3 }),
  ]);

  const { status, body } = await server.send('POST', `/photo-sets/${set.id}/save`, {
    photos: [0, 2],
  });
  expect([status, body.vaulted, body.saved.length]).toEqual([201, true, 2]);
  expect(saved()).toHaveLength(2);
  expect(scanned).toHaveLength(2);
  expect(mediaMeta.getMediaMeta(saved()[0])).toMatchObject({
    authorHandle: '@demo.room',
    inboxReviewedAt: expect.any(Number),
    provenance: { method: 'photo-set', originalName: 'secret.mp4', sourceAccount: '@demo.room' },
  });
  expect(isWhole(video)).toBe(true);
  expect(await setOf(video)).toBe(null);

  // The choice was made, so the last day adds none of the others.
  await server.check(LAST_DAY);
  expect(pick).toHaveBeenCalledTimes(1);
  expect(saved()).toHaveLength(2);
});

test('photos of a trashed video that wait for review keep it from being cleaned up', async () => {
  const [video, other] = [trashed(), trashed('secret-2.mp4')];
  const set = await readySetOf(video);
  await server.check(DELETED + 8 * DAY);
  await clean(DELETED + 8 * DAY);
  expect([video, other].map(isWhole)).toEqual([true, false]);
  expect((await setOf(video)).id).toBe(set.id);
  // Not a video in the Vault that lib/recordingCleanup.js could move.
  expect(server.waiting()).toEqual({ isBusy: false, unsaved: [] });

  // Discarded, it gets its photos like any other.
  await server.send('DELETE', `/photo-sets/${set.id}`);
  await server.check(DELETED + 9 * DAY);
  expect(isDone(video)).toBe(true);
});

test('the photo set of a trashed video goes when that is deleted for good or restored', async () => {
  for (const action of ['delete', 'restore']) {
    const video = trashed();
    const { id } = await readySetOf(video);
    const { body } = await server.send('POST', `/vault/trash/${action}`, { ids: [video.id] });
    expect(body.done).toEqual([video.id]);
    expect((await server.send('GET', '/photo-sets/current')).body.sets).toEqual([]);
    expect((await server.send('POST', `/photo-sets/${id}/save`, { photos: [0] })).status).toBe(404);
    expect((await makeSetOf(video)).status).toBe(404);
  }
  expect(saved()).toEqual([]);
});

test('makes photo sets only of videos in the trash, and only while unlocked', async () => {
  const [video, image, bare] = [
    trashed(),
    trashed('secret.jpg', { type: 'image' }),
    trashed('secret-2.mp4'),
  ];
  fs.rmSync(bare.copy);
  add('secret-3.mp4');
  const active = vaultStore.findByRel('secret-3.mp4');
  for (const file of [image, bare, active, { id: 'nope' }, { id: '__proto__' }])
    expect((await makeSetOf(file)).status).toBe(404);
  expect((await server.send('POST', '/photo-sets', { url: `${trashUrl(video)}/x` })).status).toBe(
    400,
  );

  server = start({ vaultConfigured: true, vaultSessionSecret: SECRET });
  const unlocked = { Cookie: `rollcall_vault_session=${auth.signSession(SECRET)}` };
  expect((await makeSetOf(video)).status).toBe(403);
  // Not even whether there is such a video.
  expect((await makeSetOf({ id: 'nope' })).status).toBe(403);
  const { body } = await makeSetOf(video, unlocked);
  expect((await server.send('GET', '/photo-sets/current')).body.sets).toEqual([]);
  expect((await server.send('DELETE', `/photo-sets/${body.set.id}`)).status).toBe(403);
  // Left running, it would go on into the next test.
  let sets;
  do {
    await new Promise((resolve) => setTimeout(resolve, 2));
    ({ sets } = (await server.send('GET', '/photo-sets/current', undefined, unlocked)).body);
  } while (sets[0].state !== 'ready');
});

test('a photo set asked for while the last day compares photos leaves nothing unreviewed', async () => {
  const video = trashed();
  let asked;
  pick.mockImplementation(async (...args) => {
    const result = await picking(...pictures.slice(0, 3))(...args);
    // Picking is over, so the picker no longer looks at the signal.
    if (!asked) asked = makeSetOf(video);
    return result;
  });
  await server.check(LAST_DAY);
  expect((await asked).status).toBe(202);
  expect(await finishedSetOf(video)).toMatchObject({ state: 'ready' });
  await idle();
  expect(pick).toHaveBeenCalledTimes(2);
  expect(saved()).toEqual([]);
  expect(isDone(video)).toBe(false);
});

test('sends no alert about a video whose photos wait for review', async () => {
  const video = trashed();
  pick.mockImplementationOnce(async () => {
    throw new Error('the sidecar is away');
  });
  await server.check(LAST_DAY);
  expect(record(video).trashPhotos.tries).toBe(1);
  const { id } = await readySetOf(video);
  await server.check(DELETED + 8 * DAY);
  expect(alerts).toEqual([]);

  // Discarded and still failing, it is late like any other.
  await server.send('DELETE', `/photo-sets/${id}`);
  pick.mockImplementation(async () => {
    throw new Error('the sidecar is away');
  });
  await server.check(DELETED + 9 * DAY);
  expect(alerts).toHaveLength(1);
});

test('photos that were saved count as saved when the video cannot be marked', async () => {
  const video = trashed();
  const { id } = await readySetOf(video);
  const mark = spyOn(vaultStore, 'setTrashPhotos').mockImplementation(() => {
    throw Object.assign(new Error('secret'), { code: 'SQLITE_BUSY' });
  });
  try {
    const { status } = await server.send('POST', `/photo-sets/${id}/save`, { photos: [0] });
    expect(status).toBe(201);
  } finally {
    mark.mockRestore();
  }
  expect(saved()).toHaveLength(1);
  expect(scanned).toHaveLength(1);
  expect(logs.filter((line) => line.startsWith('error'))).toEqual([
    expect.stringContaining('SQLITE_BUSY'),
  ]);
});

test('photos of a trashed video get its own date, also without its file', async () => {
  const posted = DELETED - 200 * DAY;
  add('secret.mp4', { handle: '@demo.room' });
  mediaMeta.setMediaMeta('secret.mp4', {
    ...mediaMeta.getMediaMeta('secret.mp4'),
    createdAt: posted,
  });
  const dated = toTrash('secret.mp4');
  add('secret-2.mp4');
  // Without a known date, the time it was deleted has to do once the file is gone.
  const bare = toTrash('secret-2.mp4');
  for (const [video, prefix, createdAt] of [
    [dated, 'secret-0', posted],
    [bare, 'secret-2-', DELETED],
  ]) {
    const { id } = await readySetOf(video);
    fs.rmSync(video.copy);
    const { status } = await server.send('POST', `/photo-sets/${id}/save`, { photos: [0] });
    expect(status).toBe(201);
    expect(mediaMeta.getMediaMeta(saved(prefix)[0]).createdAt).toBe(createdAt);
  }
});
