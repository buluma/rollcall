/* global Buffer, Request */
// Copies of recordings in Telegram before the Vault trash deletes them, and the
// daily notice. The cleanup, the trash and the upload code are the real ones;
// only Telegram and the clock are not. Without a copy nothing may be deleted.
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-copies-'));
const media = path.join(data, 'media');
const trash = path.join(data, '.vault-trash');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = media;
const config = require('../lib/config');
const indexer = require('../lib/faceIndexer');
const logger = require('../lib/logger');
const store = require('../lib/sqliteStore');
const telegram = require('../lib/telegramUpload');
const vaultStore = require('../lib/vaultStore');
const { createMediaDeletion } = require('../lib/mediaDeletion');
const { createRecordingCleanup } = require('../lib/recordingCleanup');
const { createRecordingCopies } = require('../lib/recordingCopies');
const { createRecordingNotice } = require('../lib/recordingNotice');
const { noteTelegramCopies } = require('../lib/recordings');
const { createBunRouter, staticDirectory } = require('../lib/bunRouter');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS, scanMediaDir } = require('../lib/mediaScanner');
const { createVaultTrashCleanup } = require('../lib/vaultTrashCleanup');

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 11, 29) / 1000;
const CHAT = '-5308';
const LIMIT = { seconds: 48 * HOUR, since: START };

let now;
let sent;
let refuse;
let signedIn;
let alerts;
let alertWorks;
let logs;
let spies;
let uploads;
let onSend;

const go = (seconds) => {
  now = seconds;
  setSystemTime(new Date(seconds * 1000));
};
const url = (name) => `/media-files/${name}`;
const alert = async (message) => {
  if (alertWorks) alerts.push(message);
  return alertWorks;
};

const account = {
  store: {
    exists: () => signedIn,
    read: () => (signedIn ? 'session' : null),
    remove: () => (signedIn = false),
  },
};
const client = () => ({
  connect: async () => {},
  destroy: async () => {},
  getInputEntity: async (id) => id,
  getDialogs: async () => [],
  async sendFile(destination, { file, caption }) {
    await onSend?.(caption);
    const error = refuse(caption);
    if (error) throw error;
    expect(fs.existsSync(file.path)).toBe(true);
    sent.push({ destination, caption, name: file.name });
  },
});
// What a started server has: only the database and the files carry over.
function start() {
  uploads = telegram.createTelegramUploads({
    config: { destination: 'me' },
    account,
    client,
    store,
    locate: (target) => ({ path: path.join(media, target.slice(13)), kind: 'video' }),
    captions: (urls) => urls,
    spoolDir: path.join(data, '.telegram-spool'),
    remux: async (source, target) => {
      fs.writeFileSync(target, MP4);
      return true;
    },
    sleep: async () => {},
  });
}
const copies = (options) => createRecordingCopies({ chat: CHAT, uploads, alert, ...options });
const cleanup = (options) =>
  createRecordingCleanup({
    marks: null,
    ageLimit: LIMIT,
    needsCopy: true,
    mediaDir: media,
    deletion: createMediaDeletion(media, indexer.deleteMediaFiles),
    getFavorites: indexer.getFavorites,
    photos: { waiting: () => ({ isBusy: false, unsaved: [] }), tick: async () => {} },
    isBusy: () => false,
    alert,
    pause: async () => {},
    ...options,
  });

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length + 8, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
}
const MP4 = (() => {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(7000, 16);
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(720 * 65536, 76);
  tkhd.writeUInt32BE(1280 * 65536, 80);
  const moov = box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd)));
  return Buffer.concat([
    box('ftyp', Buffer.from('isom0000')),
    moov,
    box('mdat', Buffer.alloc(64, 1)),
  ]);
})();

const hp = (n) => `hp-room-000000000${n}-0001-${n}.mp4`;
function add(n, addedAt = START) {
  const name = `file-${n}.mp4`;
  fs.writeFileSync(path.join(media, name), MP4);
  const { id } = vaultStore.createItem({
    storageName: name,
    originalName: hp(n),
    type: 'video',
    size: MP4.length,
    sha256: name,
  });
  const vault = store.get('vault');
  vault.items[id].uploadedAt = addedAt;
  store.set('vault', vault);
  return { id, name };
}
const record = ({ id }) => store.get('vault')?.items[id];
const isTrashed = (file) =>
  Boolean(record(file)?.deletedAt) && fs.existsSync(path.join(trash, record(file).trashName));
function photosDone() {
  for (const video of vaultStore.trashedVideos(now))
    vaultStore.setTrashPhotos(video, { done: true });
}
/** A server that runs for some hours, with its regular checks. */
async function runFor(hours, { copy = copies() } = {}) {
  const prune = createVaultTrashCleanup({ keepDays: 7, alert });
  for (let hour = 0; hour < hours; hour++) {
    go(now + HOUR);
    await cleanup().tick();
    await copy?.tick();
    photosDone();
    await prune.tick(now);
  }
}

beforeEach(() => {
  for (const namespace of [
    ...['vault', 'media-meta', 'face-index', 'excluded-video-ids', 'recording-cleanup'],
    ...['recording-cleanup-kept', 'recording-copies', 'recording-notice', 'vault-trash-cleanup'],
    ...['telegram-jobs', 'telegram-sent'],
  ])
    store.remove(namespace);
  for (const namespace of ['telegram-jobs', 'telegram-sent'])
    for (const job of store.listAll(namespace)) if (job.id) store.remove(namespace, job.id);
  for (const dir of [media, trash]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(media);
  indexer._private.saveIndex({ lastIndexed: 1 });
  config.VAULT_TRASH_PHOTOS = 6;
  go(START);
  sent = [];
  alerts = [];
  alertWorks = true;
  signedIn = true;
  refuse = () => null;
  onSend = null;
  logs = [];
  spies = ['info', 'warn', 'error'].map((level) =>
    spyOn(logger, level).mockImplementation((message) => logs.push(`${level} ${message}`)),
  );
  start();
});
afterEach(() => {
  spies.forEach((spy) => spy.mockRestore());
  // Whatever happened, no log or alert may name a file.
  expect(JSON.stringify([logs, alerts])).not.toMatch(/hp-|file-|\.mp4|vault_/);
});
afterAll(() => {
  setSystemTime();
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const rejected = () => Object.assign(new Error('no'), { errorMessage: 'MEDIA_INVALID', code: 400 });
const offline = () => new Error('socket hang up');

test('48 hours, then the trash, a copy in the chat, and only then gone for good', async () => {
  const [loved, plain] = [add(1), add(2)];
  indexer.toggleFavorite(url(loved.name));
  await runFor(47);
  expect(record(plain).deletedAt).toBeNull();
  expect(sent).toEqual([]);
  await runFor(1);
  expect(isTrashed(plain)).toBe(true);
  expect(sent).toEqual([{ destination: CHAT, caption: hp(2), name: hp(2) }]);
  await runFor(35);
  expect(isTrashed(plain)).toBe(true);
  await runFor(14);
  expect(record(plain)).toBeUndefined();
  expect(fs.readdirSync(trash)).toEqual([]);
  expect(record(loved).deletedAt).toBeNull();
  expect(sent).toHaveLength(1);
  expect(alerts).toEqual([]);
});

test('without a copy nothing is deleted, however long it takes, and it alerts once', async () => {
  const file = add(1);
  refuse = offline;
  await runFor(48 + 23);
  expect(alerts).toEqual([]);
  await runFor(20 * 24);
  expect(isTrashed(file)).toBe(true);
  expect(alerts).toHaveLength(1);
  expect(alerts[0].body).toContain('past its keep time could not be copied to Telegram yet');
  refuse = () => null;
  await runFor(24);
  expect(sent).toHaveLength(1);
  expect(record(file)).toBeUndefined();
});

test('no script and no setting that is removed later deletes one without a copy', async () => {
  const file = add(1);
  go(START + 49 * HOUR);
  await cleanup().tick();
  photosDone();
  const { deletedAt } = record(file);
  // The script has the real clock.
  setSystemTime();
  const old = Math.floor(Date.now() / 1000) - 9 * DAY;
  const vault = store.get('vault');
  Object.assign(vault.items[file.id], { uploadedAt: old - DAY, deletedAt: old });
  store.set('vault', vault);
  vaultStore.setTrashPhotos({ id: file.id, deletedAt: old }, { done: true });
  const prune = () =>
    spawnSync(process.execPath, ['scripts/prune-vault-trash.js', '--apply'], {
      cwd: path.join(import.meta.dir, '..'),
      env: { ...process.env, ROLLCALL_VAULT_RECORDINGS_TELEGRAM: '' },
    }).stdout.toString();
  expect(prune()).toContain('Kept 1 recording(s) because Telegram has no copy of them yet.');
  expect(isTrashed(file)).toBe(true);
  vaultStore.setTrashCopy({ id: file.id, deletedAt: old }, { done: true });
  expect(prune()).toContain('Removed 1 recovery copy/copies.');
  expect(record(file)).toBeUndefined();
  expect(deletedAt).toBe(START + 49 * HOUR);

  go(START);
  const other = add(2);
  await runFor(72, { copy: copies({ chat: null }) });
  expect(isTrashed(other)).toBe(true);
  expect(alerts).toHaveLength(1);
  expect(alerts[0].body).toContain('ROLLCALL_VAULT_RECORDINGS_TELEGRAM');
  // By hand it always works.
  expect(vaultStore.deleteFromTrash([other.id]).done).toEqual([other.id]);
});

test('alerts at once when signed out or when the chat is gone, and goes on after that', async () => {
  const files = [add(1), add(2)];
  signedIn = false;
  await runFor(49);
  expect(alerts).toHaveLength(1);
  expect(alerts[0].body).toContain('not signed in');
  signedIn = true;
  refuse = () => Object.assign(new Error('x'), { errorMessage: 'CHAT_WRITE_FORBIDDEN', code: 403 });
  await runFor(1);
  expect(alerts).toHaveLength(2);
  expect(alerts[1].body).toContain('cannot post to the Telegram chat');
  refuse = () => Object.assign(new Error('x'), { errorMessage: 'SESSION_REVOKED', code: 401 });
  await runFor(1);
  expect(alerts[2].body).toContain('ended the session');
  expect(signedIn).toBe(false);
  expect(files.every(isTrashed)).toBe(true);
  signedIn = true;
  refuse = () => null;
  await runFor(1);
  expect(sent).toHaveLength(2);
});

test('one that Telegram refuses does not hold up the others, and is tried less and less', async () => {
  const [bad, ...good] = [add(1), add(2), add(3)];
  let tries = 0;
  refuse = (caption) => (caption === hp(1) && ++tries ? rejected() : null);
  await runFor(48);
  expect(sent.map(({ caption }) => caption)).toEqual([hp(2), hp(3)]);
  await runFor(47);
  // After 0, 1, 3, 7, 15 and 31 hours.
  expect(tries).toBe(6);
  await runFor(48);
  expect(good.map(record)).toEqual([undefined, undefined]);
  expect(isTrashed(bad)).toBe(true);
  expect(alerts).toHaveLength(1);
  expect(alerts[0].body).toContain('cannot be sent as it is');
});

test('one that is restored while it is sent stays, and is not sent again later', async () => {
  const file = add(1);
  go(START + 48 * HOUR);
  await cleanup().tick();
  onSend = () => {
    vaultStore.restore(media, file.id);
    // The upload still has the file open.
    fs.mkdirSync(trash, { recursive: true });
    fs.writeFileSync(path.join(trash, `${file.id}-${file.name}`), MP4);
  };
  await copies().tick();
  onSend = null;
  expect(record(file).deletedAt).toBeNull();
  expect(sent).toHaveLength(1);
  go(START + 40 * DAY);
  await cleanup().tick();
  expect(isTrashed(file)).toBe(true);
  expect(vaultStore.listTrash().items[0].copy).toBe('done');
  await copies().tick();
  expect(sent).toHaveLength(1);
});

test('one that was restored before its turn is no failure', async () => {
  const [first, second] = [add(1), add(2)];
  go(START + 48 * HOUR);
  await cleanup().tick();
  refuse = (caption) => {
    if (caption !== hp(1)) return null;
    vaultStore.restore(media, first.id);
    return Object.assign(new Error('gone'), { code: 'ENOENT' });
  };
  await copies().tick();
  expect(record(first).trashCopy).toBeUndefined();
  expect(sent.map(({ caption }) => caption)).toEqual([hp(2)]);
  expect(isTrashed(second)).toBe(true);
});

test('what Hentai-Park sent itself is deleted in time without a second copy', async () => {
  const [early, late, other] = [add(1), add(2), add(3)];
  // While it is in the Vault, and once it is in the trash.
  noteTelegramCopies(['0000000001', 'ffffffffff']);
  go(START + 48 * HOUR);
  refuse = offline;
  await cleanup().tick();
  await copies().tick();
  expect(
    vaultStore
      .listTrash()
      .items.map(({ copy }) => copy)
      .sort(),
  ).toEqual(['done', 'waiting', 'waiting']);
  noteTelegramCopies(['0000000002']);
  await runFor(50);
  expect([early, late].map(record)).toEqual([undefined, undefined]);
  // Nobody confirmed this one, so it stays until it was sent.
  expect(isTrashed(other)).toBe(true);
  refuse = () => null;
  await runFor(48);
  expect(sent.map(({ caption }) => caption)).toEqual([hp(3)]);
  expect(record(other)).toBeUndefined();
});

test('the route takes ids only, works while the Vault is locked and tells nothing', async () => {
  const file = add(1);
  const router = createFaceRoutes({
    ...indexer,
    mediaDataDir: media,
    scanMediaDir,
    mediaExts: MEDIA_EXTS,
    facesBuildIndex: async () => ({ ok: true }),
    facesStatus: indexer.getStatus,
    routerFactory: createBunRouter,
    staticFactory: staticDirectory,
    vaultConfigured: true,
    vaultSessionSecret: 'test-secret',
  });
  const post = async (body) => {
    const response = await router.dispatch(
      new Request('http://localhost/vault/telegram-copies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
    return [response.status, await response.json()];
  };
  const tooMany = Array.from({ length: 201 }, () => '0000000001');
  for (const uploads of [undefined, [], 'x', ['0000000001', 'hp-room'], [1], tooMany])
    expect((await post({ uploads }))[0]).toBe(400);
  expect(record(file).trashCopy).toBeUndefined();
  const list = await router.dispatch(new Request('http://localhost/vault/trash'));
  expect(list.status).toBe(403);
  expect(await post({ uploads: ['ffffffffff'] })).toEqual([200, { ok: true }]);
  expect(await post({ uploads: ['0000000001'] })).toEqual([200, { ok: true }]);
  expect(record(file).trashCopy.done).toBe(true);
});

test('files deleted by hand are neither sent nor held back', async () => {
  const file = add(1);
  const deletion = createMediaDeletion(media, indexer.deleteMediaFiles);
  const urls = [url(file.name)];
  deletion.deleteFiles(urls, deletion.prepareVaultDeletes(urls));
  expect(vaultStore.listTrash().items[0]).not.toHaveProperty('copy');
  await runFor(9 * 24);
  expect(sent).toEqual([]);
  expect(record(file)).toBeUndefined();
});

test('what someone sends goes before the next copy, and nothing is sent twice at once', async () => {
  add(1);
  add(2);
  go(START + 48 * HOUR);
  const mine = add(3, now);
  await cleanup().tick();
  onSend = (caption) => {
    if (caption === hp(1)) uploads.enqueue([url(mine.name)]);
  };
  const running = copies();
  await Promise.all([running.tick(), running.tick()]);
  await uploads.idle();
  expect(sent.map(({ destination }) => destination)).toEqual([CHAT, 'me']);
  await running.tick();
  expect(sent.map(({ caption }) => caption)).toEqual([hp(1), url(mine.name), hp(2)]);
});

test('the trash tells whether a copy was sent, but not how that went', async () => {
  add(1);
  go(START + 48 * HOUR);
  await cleanup().tick();
  expect(vaultStore.listTrash().items[0].copy).toBe('waiting');
  await copies().tick();
  expect(vaultStore.listTrash().items[0].copy).toBe('done');
  const [candidate] = vaultStore.pruneDeleted({ cutoffSeconds: 0, at: now + 2 * DAY }).candidates;
  expect(candidate).toMatchObject({ waiting: true, waitingForCopy: false });
  expect(candidate.item).not.toHaveProperty('trashCopy');
});

test('a notice a day says how many go, only while there are any', async () => {
  const notice = (options) =>
    createRecordingNotice({
      ageLimit: LIMIT,
      mediaDir: media,
      getFavorites: indexer.getFavorites,
      getUnsaved: () => [],
      hasCopies: true,
      alert,
      ...options,
    });
  const files = [add(1), add(2), add(3, START + 20 * HOUR), add(4, START - HOUR)];
  indexer.toggleFavorite(url(files[1].name));
  const check = async (hours) => {
    go(START + hours * HOUR);
    await notice().tick();
    return alerts.splice(0).map(({ title }) => title);
  };
  expect(await check(1)).toEqual([]);
  alertWorks = false;
  expect(await check(24)).toEqual([]);
  alertWorks = true;
  expect(await check(24)).toEqual(['Rollcall: 1 recording about to go']);
  expect(await check(47)).toEqual([]);
  expect(await check(48)).toEqual(['Rollcall: 2 recordings about to go']);
  for (const file of [files[0], files[2]]) indexer.toggleFavorite(url(file.name));
  expect(await check(72)).toEqual([]);

  indexer.toggleFavorite(url(files[2].name));
  await notice({ hasCopies: false }).tick();
  expect(alerts[0].body).not.toContain('Telegram');
  await notice({ alert: null }).tick();
  const broken = mock(() => {
    throw Object.assign(new Error('hp-secret.mp4'), { code: 'EIO' });
  });
  go(now + 2 * DAY);
  await notice({ getFavorites: broken }).tick();
  expect(logs.at(-1)).toBe('warn Notice about recordings failed: EIO');
});
