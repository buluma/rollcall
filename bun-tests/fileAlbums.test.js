/* global Request */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-file-albums-'));
const media = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = media;
const auth = require('../lib/auth');
const store = require('../lib/sqliteStore');
const indexer = require('../lib/faceIndexer');
const vaultStore = require('../lib/vaultStore');
const { createBunRouter } = require('../lib/bunRouter');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS, scanMediaDir } = require('../lib/mediaScanner');

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

// Albums of picked files (RC-196), through the router, store and Vault that the
// server uses.
const SECRET = 'album-secret';
const unlocked = { cookie: `rollcall_vault_session=${auth.signSession(SECRET)}` };
const router = createFaceRoutes({
  ...indexer,
  routerFactory: createBunRouter,
  mediaDataDir: media,
  scanMediaDir,
  mediaExts: MEDIA_EXTS,
  facesBuildIndex: indexer.buildIndex,
  facesStatus: indexer.getStatus,
  fileAlbums: store.fileAlbums,
  vaultConfigured: true,
  vaultSessionSecret: SECRET,
});
const url = (rel) => vaultStore.urlFromRel(rel);
const NAMES = ['new.jpg', 'sub/clip é.mp4', 'old.jpg', 'secret.jpg'];

async function call(method, target, { body, headers } = {}) {
  const answer = await router.dispatch(
    new Request(`http://localhost${target}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(body && { body: JSON.stringify(body) }),
    }),
  );
  return { status: answer.status, body: await answer.json() };
}
const create = async (name = 'Trip') =>
  (await call('POST', '/file-albums', { body: { name } })).body.album.id;
const add = (id, rels, headers) =>
  call('POST', `/file-albums/${id}/files`, { body: { urls: rels.map(url) }, headers });
const takeOut = (id, rels, headers) =>
  call('DELETE', `/file-albums/${id}/files`, { body: { urls: rels.map(url) }, headers });
const open = (id, headers, query = '') =>
  call('GET', `/media-list?gallery=1&album=${id}${query}`, { headers });
const shown = async (...args) => (await open(...args)).body.files.map((file) => file.url);
const albumOf = async (id, headers) => (await call('GET', `/file-albums/${id}`, { headers })).body;
const hide = (rel) =>
  vaultStore.createItem({
    ...{ storageName: rel, originalName: rel, type: 'image', size: 1, sha256: rel },
  });

beforeEach(() => {
  store.remove('vault');
  for (const { id } of store.fileAlbums.list()) store.fileAlbums.remove(id);
  fs.rmSync(media, { recursive: true, force: true });
  fs.mkdirSync(path.join(media, 'sub'), { recursive: true });
  // Newest first, in the order of NAMES.
  NAMES.forEach((name, index) => {
    fs.writeFileSync(path.join(media, name), name);
    fs.utimesSync(path.join(media, name), 2000 - index, 2000 - index);
  });
});

test('makes, lists, renames and deletes albums', async () => {
  const made = await call('POST', '/file-albums', { body: { name: '  Trip ' } });
  expect(made.status).toBe(201);
  const { id } = made.body.album;
  expect(made.body.album).toEqual({ id, name: 'Trip', count: 0, cover: null });
  await create('Second');
  const names = async () => (await call('GET', '/file-albums')).body.albums.map((a) => a.name);
  expect(await names()).toEqual(['Trip', 'Second']);

  const renamed = await call('PATCH', `/file-albums/${id}`, { body: { name: 'Beach' } });
  expect(renamed.body.album.name).toBe('Beach');
  await add(id, ['new.jpg']);
  expect((await call('DELETE', `/file-albums/${id}`, { headers: unlocked })).status).toBe(200);
  expect(await names()).toEqual(['Second']);
  expect(fs.existsSync(path.join(media, 'new.jpg'))).toBe(true);
});

test('refuses names that are none, and albums that are not there', async () => {
  const id = await create();
  for (const name of [undefined, ' ', 'x'.repeat(121), 5]) {
    expect((await call('POST', '/file-albums', { body: { name } })).status).toBe(400);
    expect((await call('PATCH', `/file-albums/${id}`, { body: { name } })).status).toBe(400);
  }
  const gone = [
    await call('GET', '/file-albums/gone'),
    await call('PATCH', '/file-albums/gone', { body: { name: 'x' } }),
    await call('DELETE', '/file-albums/gone', { headers: unlocked }),
    await add('gone', ['new.jpg']),
    await takeOut('gone', ['new.jpg']),
    await open('gone'),
    await open(`${id}&album=${id}`),
  ];
  expect(gone.map(({ status }) => status)).toEqual(gone.map(() => 404));
});

test('adds each file once, and says what was there or is gone', async () => {
  const id = await create();
  const first = await add(id, ['old.jpg', 'sub/clip é.mp4', 'old.jpg']);
  expect(first).toEqual({ status: 200, body: { added: 2, already: 0, missing: 0 } });
  const second = await add(id, ['old.jpg', 'new.jpg', 'gone.jpg', '../outside.jpg']);
  expect(second.body).toEqual({ added: 1, already: 1, missing: 2 });
  // Another way to write the same address.
  const again = await call('POST', `/file-albums/${id}/files`, {
    body: { urls: ['/media-files/%6Eew.jpg'] },
  });
  expect(again.body).toEqual({ added: 0, already: 1, missing: 0 });
  expect((await albumOf(id)).album).toMatchObject({ count: 3, cover: url('new.jpg') });
});

test('takes up to 500 files at a time', async () => {
  const id = await create();
  const many = Array.from({ length: 500 }, (_, index) => `many-${index}.jpg`);
  for (const name of many) fs.writeFileSync(path.join(media, name), '');
  expect((await add(id, many)).body.added).toBe(500);
  expect((await add(id, [...many, 'new.jpg'])).status).toBe(400);
  for (const urls of [undefined, [], 'x', [5]])
    for (const method of ['POST', 'DELETE'])
      expect((await call(method, `/file-albums/${id}/files`, { body: { urls } })).status).toBe(400);
});

test('opens in the gallery, with its filters, order and pages', async () => {
  const id = await create();
  await add(id, ['old.jpg', 'sub/clip é.mp4', 'new.jpg']);
  const all = ['new.jpg', 'sub/clip é.mp4', 'old.jpg'].map(url);
  expect(await shown(id)).toEqual(all);
  expect(await shown(id, {}, '&sort=date-asc')).toEqual([...all].reverse());
  expect(await shown(id, {}, '&type=video')).toEqual([all[1]]);
  const page = (await open(id, {}, '&limit=1&offset=1')).body;
  expect(page).toMatchObject({ total: 3, typeCounts: { image: 2, video: 1 } });
  expect(page.files.map((file) => file.url)).toEqual([all[1]]);
});

test('takes files out without deleting them', async () => {
  const id = await create();
  await add(id, ['old.jpg', 'new.jpg']);
  expect((await takeOut(id, ['old.jpg', 'secret.jpg'])).body).toEqual({ removed: 1 });
  expect(await shown(id)).toEqual([url('new.jpg')]);
  expect(fs.existsSync(path.join(media, 'old.jpg'))).toBe(true);
});

test('leaves out a file that is gone, and has it back when it returns', async () => {
  const id = await create();
  await add(id, ['new.jpg', 'old.jpg']);
  await call('DELETE', '/batch', { body: { urls: [url('new.jpg')] } });
  expect(await shown(id)).toEqual([url('old.jpg')]);
  expect((await albumOf(id)).album).toMatchObject({ count: 1, cover: url('old.jpg') });
  fs.writeFileSync(path.join(media, 'new.jpg'), 'again');
  expect(await shown(id)).toContain(url('new.jpg'));
});

test('a file restored from the Vault trash is back in its albums', async () => {
  const id = await create();
  const { id: item } = hide('secret.jpg');
  await add(id, ['secret.jpg'], unlocked);
  await call('DELETE', '/batch', { body: { urls: [url('secret.jpg')] }, headers: unlocked });
  expect((await albumOf(id, unlocked)).album).toMatchObject({ count: 0, cover: null });
  vaultStore.restore(media, item);
  expect(await shown(id, unlocked)).toEqual([url('secret.jpg')]);
  expect(await shown(id)).toEqual([]);
});

test('does not touch what is kept in memory about the library', async () => {
  const token = store.changeToken();
  const id = await create();
  await add(id, ['new.jpg']);
  await takeOut(id, ['new.jpg']);
  expect(store.changeToken()).toBe(token);
});

describe('while the Vault is locked', () => {
  // The same album with and without a Vault file must look the same.
  async function twins() {
    const [plain, mixed] = [await create('Same'), await create('Same')];
    await add(plain, ['old.jpg']);
    await add(mixed, ['secret.jpg', 'old.jpg']);
    hide('secret.jpg');
    return { plain, mixed };
  }
  const expectSame = (one, other, { plain, mixed }) =>
    expect(JSON.parse(JSON.stringify(other).replaceAll(mixed, plain))).toEqual(one);

  test('an album with Vault files looks like one without them', async () => {
    const ids = await twins();
    const { albums } = (await call('GET', '/file-albums')).body;
    expect(albums[1]).toEqual({ id: ids.mixed, name: 'Same', count: 1, cover: url('old.jpg') });
    expectSame(albums[0], albums[1], ids);
    expectSame(await albumOf(ids.plain), await albumOf(ids.mixed), ids);
    for (const query of ['', '&timeZone=UTC', '&sort=name', '&type=image', '&vault=unvaulted'])
      expectSame(await open(ids.plain, {}, query), await open(ids.mixed, {}, query), ids);
    expect((await open(ids.mixed, {}, '&vault=vaulted')).status).toBe(403);

    expect((await albumOf(ids.mixed, unlocked)).album).toMatchObject({ count: 2 });
    expect(await shown(ids.mixed, unlocked)).toEqual(['old.jpg', 'secret.jpg'].map(url));
  });

  test('a file that moves to the Vault and back keeps its place', async () => {
    const id = await create();
    await add(id, ['new.jpg', 'old.jpg']);
    hide('new.jpg');
    expect((await albumOf(id)).album).toMatchObject({ count: 1, cover: url('old.jpg') });
    expect(await shown(id)).toEqual([url('old.jpg')]);
    vaultStore.releaseFiles(['new.jpg']);
    expect(await shown(id)).toEqual(['new.jpg', 'old.jpg'].map(url));
  });

  test('a Vault file answers like one that is gone, in the album or not', async () => {
    const { plain, mixed } = await twins();
    const gone = { added: 0, already: 0, missing: 1 };
    for (const id of [plain, mixed]) {
      expect((await add(id, ['secret.jpg'])).body).toEqual(gone);
      expect((await takeOut(id, ['secret.jpg'])).body).toEqual({ removed: 0 });
    }
    expect((await add(plain, ['gone.jpg'])).body).toEqual(gone);
    expect((await albumOf(plain, unlocked)).album.count).toBe(1);
    expect((await albumOf(mixed, unlocked)).album.count).toBe(2);
  });

  test('no album can be deleted, which would tell or drop what is hidden', async () => {
    const { plain, mixed } = await twins();
    const answers = [];
    for (const id of [plain, mixed, 'gone'])
      answers.push(await call('DELETE', `/file-albums/${id}`));
    expect(answers[0].status).toBe(403);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect((await albumOf(mixed, unlocked)).album.count).toBe(2);
  });
});
