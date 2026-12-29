/* global Response */
// Rollcall deleting old Vault trash by itself (RC-172). These files are in no
// backup, so whatever is unclear must keep the file.
import { serve } from 'bun';
import { afterAll, beforeEach, afterEach, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-trash-cleanup-'));
const media = path.join(data, 'media');
const trash = path.join(data, '.vault-trash');
fs.mkdirSync(media);
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = media;
const store = require('../lib/sqliteStore');
const logger = require('../lib/logger');
const vaultStore = require('../lib/vaultStore');
const { createNtfySender } = require('../lib/integrityAlerts');
const { createVaultTrashCleanup } = require('../lib/vaultTrashCleanup');

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const KEEP = 7 * DAY;
// The fake clock: when every file below was deleted.
const DELETED = Date.UTC(2026, 11, 1) / 1000;

const received = [];
let status = 200;
const ntfy = serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    received.push({ title: request.headers.get('title'), body: await request.text() });
    return new Response('{}', { status });
  },
});
const alert = createNtfySender(`http://127.0.0.1:${ntfy.port}/trash-test`, 'Vault trash alert');
// A new one is what a restarted server has: only the database carries over.
const start = () => createVaultTrashCleanup({ keepDays: 7, alert });

let logs;
let spies;
beforeEach(() => {
  for (const namespace of ['vault', 'vault-trash-cleanup']) store.remove(namespace);
  fs.rmSync(trash, { recursive: true, force: true });
  received.length = 0;
  status = 200;
  logs = [];
  spies = ['info', 'warn', 'error'].map((level) =>
    spyOn(logger, level).mockImplementation((message) => logs.push(`${level} ${message}`)),
  );
});
afterEach(() => spies.forEach((spy) => spy.mockRestore()));
afterAll(() => {
  ntfy.stop(true);
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

function change(id, fields) {
  const vault = store.get('vault');
  Object.assign(vault.items[id], fields);
  store.set('vault', vault);
}
/** A Vault file in the trash; `fields` replace parts of its record. */
function trashed(name, fields = {}) {
  fs.writeFileSync(path.join(media, name), 'image bytes');
  const { id } = vaultStore.createItem({
    storageName: name,
    originalName: `secret ${name}`,
    type: 'image',
    size: 1024 * 1024,
    sha256: name,
  });
  const prepared = vaultStore.prepareDelete(media, `/media-files/${name}`);
  vaultStore.completeDeletes([prepared]);
  fs.rmSync(path.join(media, name));
  change(id, { uploadedAt: DELETED - DAY, deletedAt: DELETED, ...fields });
  return { id, copy: prepared.trashPath };
}
const record = ({ id }) => store.get('vault').items[id];
const isWhole = (file) => fs.existsSync(file.copy) && Boolean(record(file));
const isGone = (file) => !fs.existsSync(file.copy) && !record(file);
/** Checks every hour, as the server does. */
async function check(cleanup, from, hours) {
  for (let hour = 0; hour <= hours; hour++) await cleanup.tick(from + hour * HOUR);
}
/** Counts writes: every one changes the token other caches depend on. */
async function writes(run) {
  const set = spyOn(store, 'set');
  const before = store.changeToken();
  try {
    await run();
    return { sets: set.mock.calls.length, changed: store.changeToken() !== before };
  } finally {
    set.mockRestore();
  }
}
/** Makes one trashed file impossible to remove, as rmSync refuses a folder. */
function jam(file) {
  fs.rmSync(file.copy);
  fs.mkdirSync(file.copy);
}

test('is off unless switched on, and needs a keep time it can read', () => {
  const config = (env) => {
    const { stdout } = spawnSync(
      process.execPath,
      [
        '-e',
        `const c = require('./lib/config'); console.log(c.VAULT_TRASH_CLEANUP, c.VAULT_TRASH_DAYS)`,
      ],
      {
        cwd: path.join(import.meta.dir, '..'),
        env: {
          PATH: process.env.PATH,
          ROLLCALL_VAULT_TRASH_CLEANUP: '',
          ROLLCALL_VAULT_TRASH_DAYS: '',
          ...env,
        },
      },
    );
    return stdout.toString().trim();
  };
  const on = { ROLLCALL_VAULT_TRASH_CLEANUP: 'true' };
  expect(config({})).toBe('false 7');
  expect(config({ ROLLCALL_VAULT_TRASH_CLEANUP: 'yes' })).toBe('false 7');
  expect(config(on)).toBe('true 7');
  expect(config({ ...on, ROLLCALL_VAULT_TRASH_DAYS: '30' })).toBe('true 30');
  // A typo must not quietly shorten 30 days to 7.
  for (const days of ['30d', '0', '-1', '1.5'])
    expect(config({ ...on, ROLLCALL_VAULT_TRASH_DAYS: days })).toBe('false 7');
});

test('deletes a file within a day after its keep time, never before', async () => {
  const old = trashed('old.jpg');
  const younger = trashed('younger.jpg', { deletedAt: DELETED + DAY });
  const cleanup = start();
  await check(cleanup, DELETED + KEEP - 30 * HOUR, 29);
  await cleanup.tick(DELETED + KEEP - 1);
  expect(isWhole(old)).toBe(true);

  await check(cleanup, DELETED + KEEP, 11);
  expect(isWhole(old)).toBe(true);
  expect(logs).toEqual([]);
  await check(cleanup, DELETED + KEEP + 12 * HOUR, 11);
  expect(isGone(old)).toBe(true);
  expect(isWhole(younger)).toBe(true);
  // Count and size only.
  expect(logs).toEqual(['info Deleted 1 file (1.0 MB) from the Vault trash for good']);
  await check(cleanup, DELETED + DAY + KEEP, 23);
  expect(isGone(younger)).toBe(true);
  expect(received).toEqual([]);
});

test('a file that expires during a wait is deleted within about a day too', async () => {
  trashed('a.jpg');
  const late = trashed('b.jpg', { deletedAt: DELETED + 1 });
  const cleanup = start();
  await check(cleanup, DELETED + KEEP, 12);
  expect(isWhole(late)).toBe(true);
  await check(cleanup, DELETED + KEEP + 13 * HOUR, 12);
  expect(isGone(late)).toBe(true);
});

test('a check with nothing to delete writes and logs nothing', async () => {
  const cleanup = start();
  expect(await writes(() => check(cleanup, DELETED, 3))).toEqual({ sets: 0, changed: false });
  trashed('kept.jpg');
  expect(await writes(() => check(cleanup, DELETED + DAY, 48))).toEqual({
    sets: 0,
    changed: false,
  });
  expect(logs).toEqual([]);
});

test('a missing recovery copy keeps its record, without a write or an alert', async () => {
  const lost = trashed('lost.jpg');
  fs.rmSync(lost.copy);
  const cleanup = start();
  expect(await writes(() => check(cleanup, DELETED + KEEP, 48))).toEqual({
    sets: 0,
    changed: false,
  });
  // Nor when another file is deleted.
  const old = trashed('old.jpg');
  await check(cleanup, DELETED + KEEP + 3 * DAY, 12);
  expect(isGone(old)).toBe(true);
  expect(record(lost)).toBeTruthy();
  expect([received, logs.length]).toEqual([[], 1]);
});

test('works across restarts, and after being off for a while', async () => {
  const old = trashed('old.jpg');
  // Restarted before every check.
  for (let hour = 0; hour < 12; hour++) await start().tick(DELETED + KEEP + hour * HOUR);
  expect(isWhole(old)).toBe(true);
  await start().tick(DELETED + KEEP + 12 * HOUR);
  expect(isGone(old)).toBe(true);

  const later = trashed('later.jpg');
  const back = DELETED + 90 * DAY;
  await check(start(), back, 11);
  expect(isWhole(later)).toBe(true);
  await start().tick(back + 12 * HOUR);
  expect(isGone(later)).toBe(true);
});

test.each([
  ['missing', undefined],
  ['null', null],
  ['zero', 0],
  ['negative', -DELETED],
  ['from a clock at its start', 86400],
  ['in minutes', Math.floor(DELETED / 60)],
  ['in milliseconds', DELETED * 1000],
  ['in the future', DELETED + 365 * DAY],
  ['before the upload', DELETED - 2 * DAY],
  ['text', String(DELETED)],
  ['a date text', '2026-12-01T00:00:00Z'],
  ['true', true],
  ['a fraction', DELETED + 0.5],
])('keeps a file whose deletion time is %s', async (_, deletedAt) => {
  const odd = trashed('odd.jpg', { deletedAt });
  const old = trashed('old.jpg');
  await check(start(), DELETED + KEEP + DAY, 48);
  expect(isWhole(odd)).toBe(true);
  expect(isGone(old)).toBe(true);
});

test('a clock that is wrong for some hours deletes nothing', async () => {
  const kept = trashed('kept.jpg');
  const old = trashed('old.jpg', { deletedAt: DELETED - KEEP, uploadedAt: DELETED - KEEP });
  const year = 365 * DAY;
  const cleanup = start();
  // Wrong before anything was found, then right again.
  await check(cleanup, DELETED + DAY + year, 11);
  await check(cleanup, DELETED + DAY + 11 * HOUR, 11);
  expect([kept, old].map(isWhole)).toEqual([true, true]);
  // It jumps during the wait: only what was past its time before goes.
  await cleanup.tick(DELETED + 2 * DAY + year);
  expect(isGone(old)).toBe(true);
  await check(cleanup, DELETED + 2 * DAY + year + HOUR, 11);
  await check(cleanup, DELETED + 3 * DAY, 23);
  expect(isWhole(kept)).toBe(true);
  // Far in the past, as after a dead clock battery.
  await check(cleanup, 0, 24);
  expect(isWhole(kept)).toBe(true);
});

test('a longer keep time counts at once, a shorter one after the wait', async () => {
  const old = trashed('old.jpg');
  const days = (keepDays) => createVaultTrashCleanup({ keepDays, alert });
  await check(days(7), DELETED + KEEP, 11);
  await check(days(30), DELETED + KEEP + 12 * HOUR, 24);
  expect(isWhole(old)).toBe(true);
  await check(days(1), DELETED + KEEP + 37 * HOUR, 11);
  expect(isWhole(old)).toBe(true);
  await days(1).tick(DELETED + KEEP + 49 * HOUR);
  expect(isGone(old)).toBe(true);
});

test('keeps a file that is restored between the check and the delete', async () => {
  const [restored, again, old] = ['restored.jpg', 'again.jpg', 'old.jpg'].map((n) => trashed(n));
  const cleanup = start();
  await check(cleanup, DELETED + KEEP, 11);
  const { transaction } = store;
  const spy = spyOn(store, 'transaction').mockImplementationOnce((callback) => {
    vaultStore.restore(media, restored.id);
    // Restored and deleted again: its keep time starts over.
    vaultStore.restore(media, again.id);
    const prepared = vaultStore.prepareDelete(media, '/media-files/again.jpg');
    vaultStore.completeDeletes([prepared]);
    return transaction(callback);
  });
  await cleanup.tick(DELETED + KEEP + 12 * HOUR);
  expect(spy).toHaveBeenCalledTimes(1);
  spy.mockRestore();
  expect(isGone(old)).toBe(true);
  expect(fs.existsSync(path.join(media, 'restored.jpg'))).toBe(true);
  expect(record(restored).deletedAt).toBeNull();
  expect(isWhole(again)).toBe(true);
});

test('one file that cannot be removed stays, is retried and alerts once', async () => {
  const [stuck, old] = [trashed('stuck.jpg'), trashed('old.jpg')];
  jam(stuck);
  const from = DELETED + KEEP;
  await check(start(), from, 12);
  expect(isGone(old)).toBe(true);
  expect(isWhole(stuck)).toBe(true);
  expect(received).toEqual([
    {
      title: 'Rollcall: Vault trash not cleaned up',
      body: "1 file past its keep time could not be deleted from the Vault trash. It stays there and Rollcall tries again. See Rollcall's log.",
    },
  ]);
  expect(logs).toEqual([
    'info Deleted 1 file (1.0 MB) from the Vault trash for good',
    expect.stringMatching(/^error 1 file could not be deleted from the Vault trash \(\w+\)$/),
  ]);
  // Not at every check, nor after a restart.
  const { sets } = await writes(() => check(start(), from + 13 * HOUR, 40));
  expect(sets).toBeLessThan(8);
  expect(received).toHaveLength(1);

  fs.rmdirSync(stuck.copy);
  fs.writeFileSync(stuck.copy, 'image bytes');
  await check(start(), from + 60 * HOUR, 24);
  expect(isGone(stuck)).toBe(true);
  // Solved, so the next problem is a new one.
  const next = trashed('next.jpg');
  jam(next);
  await check(start(), from + 90 * HOUR, 24);
  expect(received).toHaveLength(2);
  expect(JSON.stringify([received, logs])).not.toMatch(/\.jpg|secret|vault_/);
});

test('an alert that could not be delivered is sent again', async () => {
  jam(trashed('stuck.jpg'));
  status = 503;
  await check(start(), DELETED + KEEP, 12);
  expect(received).toHaveLength(1);
  status = 200;
  await check(start(), DELETED + KEEP + 13 * HOUR, 40);
  expect(received).toHaveLength(2);
});

test('a run that stops with an error alerts once, keeps everything and recovers', async () => {
  const old = trashed('old.jpg');
  const cleanup = start();
  await check(cleanup, DELETED + KEEP, 11);
  const spy = spyOn(store, 'transaction').mockImplementation(() => {
    throw Object.assign(new Error('disk I/O error at /private/secret.jpg'), { code: 'SQLITE_IO' });
  });
  await check(cleanup, DELETED + KEEP + 12 * HOUR, 5);
  spy.mockRestore();
  expect(isWhole(old)).toBe(true);
  expect(received).toEqual([
    {
      title: 'Rollcall: Vault trash not cleaned up',
      body: "The Vault trash cleanup stopped with an error, so files past their keep time are still there. Rollcall tries again. See Rollcall's log.",
    },
  ]);
  expect(logs[0]).toBe('error Vault trash cleanup failed: SQLITE_IO');
  await cleanup.tick(DELETED + KEEP + 18 * HOUR);
  expect(isGone(old)).toBe(true);
  expect(received).toHaveLength(1);
});

test('without an ntfy topic a failure is only logged', async () => {
  jam(trashed('stuck.jpg'));
  await check(createVaultTrashCleanup({ keepDays: 7, alert: null }), DELETED + KEEP, 12);
  expect(logs).toHaveLength(1);
});

test('never removes anything outside the trash folder', async () => {
  const outside = path.join(data, 'outside.jpg');
  const inMedia = path.join(media, 'library.jpg');
  for (const file of [outside, inMedia]) fs.writeFileSync(file, 'keep me');
  const names = ['../outside.jpg', '../media/library.jpg', outside, '..', '.', '', 5, null];
  const files = names.map((trashName, i) => trashed(`f${i}.jpg`, { trashName }));
  await check(start(), DELETED + KEEP, 48);
  for (const file of [outside, inMedia]) expect(fs.readFileSync(file, 'utf8')).toBe('keep me');
  expect(files.every((file) => record(file) && fs.existsSync(file.copy))).toBe(true);
  // By hand, such a record can go, but still not the file it points at.
  expect(vaultStore.deleteFromTrash([files[0].id]).done).toEqual([files[0].id]);
  expect(fs.existsSync(outside)).toBe(true);
  expect(received).toEqual([]);
});
