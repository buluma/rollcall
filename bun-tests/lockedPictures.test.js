// While the Vault is locked only pictures of Library files are served (RC-205).
// The files of thumbnails, frames and face crops stay on disk after what they
// show is gone, and then nothing says any more that they are from the Vault.
import { afterAll, beforeEach, expect, setSystemTime, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

/* global Request */
const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-locked-pictures-'));
const media = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = media;
fs.mkdirSync(media);
const auth = require('../lib/auth');
const store = require('../lib/sqliteStore');
const indexer = require('../lib/faceIndexer');
const mediaMeta = require('../lib/mediaMeta');
const vaultStore = require('../lib/vaultStore');
const { createBunRouter, staticDirectory } = require('../lib/bunRouter');
const { cardFilename } = require('../lib/cardPictures');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS, listMediaDir, scanMediaDir } = require('../lib/mediaScanner');
const { thumbFilename } = require('../lib/thumbnailer');
const { loadIndex, saveIndex } = indexer._private;

const SECRET = 'locked-pictures-secret';
const unlocked = { cookie: `rollcall_vault_session=${auth.signSession(SECRET)}` };
const url = (name) => `/media-files/${encodeURIComponent(name)}`;
const frame = (sec, name) => thumbFilename(`album-frame:${sec}:${name}`);
const face = (id, name, more) => ({
  id,
  personId: 'mix',
  mediaUrl: url(name),
  frameSec: 1,
  qualityScore: 0.5,
  cropUrl: `/api/media/face/${id}.jpg`,
  embedding: Array.from({ length: 512 }, (_, i) => (i === 3 ? 1 : 0)),
  ...more,
});

let router;
const status = async (target, headers = {}) =>
  (await router.dispatch(new Request(`http://localhost${target}`, { headers }))).status;
const thumb = (name, headers) => status(`/media-thumbs/${name}`, headers);
const crop = (id, headers) => status(`/face/${id}.jpg`, headers);
const draw = (...names) => {
  for (const name of names) fs.writeFileSync(path.join(mediaMeta.THUMBS_DIR, name), 'picture');
};
const addFile = (name) => fs.writeFileSync(path.join(media, name), name);
const toVault = (name) =>
  vaultStore.createItem({
    storageName: name,
    originalName: name,
    type: 'video',
    size: 1,
    sha256: name,
  });

beforeEach(() => {
  for (const namespace of ['face-index', 'vault', 'media-meta', 'face-corrections'])
    store.remove(namespace);
  for (const dir of [media, mediaMeta.THUMBS_DIR, indexer.FACES_DIR]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const name of ['open é.mp4', 'secret.mp4']) addFile(name);
  toVault('secret.mp4');
  const faces = [face('face_open', 'open é.mp4'), face('face_secret', 'secret.mp4')];
  saveIndex({
    ...loadIndex(),
    faces,
    persons: [
      { id: 'mix', name: 'Mix', mediaUrls: faces.map(({ mediaUrl }) => mediaUrl), faceCount: 2 },
    ],
  });
  for (const id of ['face_open', 'face_secret'])
    fs.writeFileSync(path.join(indexer.FACES_DIR, `${id}.jpg`), id);
  router = createFaceRoutes({
    ...indexer,
    routerFactory: createBunRouter,
    staticFactory: staticDirectory,
    mediaDataDir: media,
    mediaThumbsDir: mediaMeta.THUMBS_DIR,
    facesDir: indexer.FACES_DIR,
    scanMediaDir,
    listMediaDir,
    mediaExts: MEDIA_EXTS,
    facesBuildIndex: indexer.buildIndex,
    facesStatus: indexer.getStatus,
    momentAlbums: store.momentAlbums,
    vaultConfigured: true,
    vaultSessionSecret: SECRET,
  });
});
afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

test('pictures of Library files are served, those of Vault files only when unlocked', async () => {
  const all = (name) => [
    thumbFilename(name),
    thumbFilename(`album:${name}`),
    cardFilename(name),
    frame(1, name),
  ];
  draw(...all('open é.mp4'), ...all('secret.mp4'));
  for (const name of all('open é.mp4')) expect(await thumb(name)).toBe(200);
  for (const name of all('secret.mp4')) {
    expect(await thumb(name)).toBe(403);
    expect(await thumb(name, unlocked)).toBe(200);
  }
  expect([await crop('face_open'), await crop('face_secret')]).toEqual([200, 403]);
});

test('a frame and a crop stay hidden once their face is removed', async () => {
  draw(frame(1, 'secret.mp4'));
  indexer.rejectFace('face_secret');
  fs.writeFileSync(path.join(indexer.FACES_DIR, 'face_secret.jpg'), 'left over');
  expect(await thumb(frame(1, 'secret.mp4'))).toBe(403);
  expect(await crop('face_secret')).toBe(403);
  expect(await crop('face_secret', unlocked)).toBe(200);
});

test('so do the pictures of a Vault file that was deleted, and a cover without a person', async () => {
  const names = [thumbFilename('secret.mp4'), cardFilename('secret.mp4')];
  draw(...names);
  fs.writeFileSync(path.join(indexer.FACES_DIR, 'person_gone.jpg'), 'left over');
  fs.rmSync(path.join(media, 'secret.mp4'));
  store.remove('vault');
  for (const name of names) expect(await thumb(name)).toBe(403);
  expect(await crop('person_gone')).toBe(403);
});

test('a thumbnail asked for through a link or an odd path counts as the real file', async () => {
  fs.symlinkSync(path.join(media, 'secret.mp4'), path.join(media, 'link.mp4'));
  fs.symlinkSync(path.join(media, 'open é.mp4'), path.join(media, 'open-link.mp4'));
  draw(...['link.mp4', './secret.mp4', 'open-link.mp4'].map(thumbFilename));
  const later = new Date(Date.now() + 60_000);
  for (const name of fs.readdirSync(mediaMeta.THUMBS_DIR))
    fs.utimesSync(path.join(mediaMeta.THUMBS_DIR, name), later, later);
  for (const rel of ['link.mp4', '%2E%2Fsecret.mp4', 'open-link.mp4'])
    expect(await status(`/thumb/${rel}`, unlocked)).toBe(302);
  expect(await thumb(thumbFilename('link.mp4'))).toBe(403);
  expect(await thumb(thumbFilename('./secret.mp4'))).toBe(403);
  expect(await thumb(thumbFilename('open-link.mp4'))).toBe(200);
});

test('a thumbnail that was just made is served without reading the library', async () => {
  expect(await thumb(thumbFilename('later.mp4'))).toBe(403);
  addFile('later.mp4');
  draw(thumbFilename('later.mp4'));
  expect(await thumb(thumbFilename('later.mp4'))).toBe(403);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(mediaMeta.THUMBS_DIR, thumbFilename('later.mp4')), later, later);
  expect(await status('/thumb/later.mp4')).toBe(302);
  expect(await thumb(thumbFilename('later.mp4'))).toBe(200);
});

test('the start of a saved moment is served for a Library video only', async () => {
  const album = store.momentAlbums.createAlbum('Moments');
  for (const name of ['open é.mp4', 'secret.mp4']) {
    store.momentAlbums.addEntry(album.id, { mediaUrl: url(name), start: 3.5, end: 5 });
    draw(frame(3.5, name));
  }
  expect(await thumb(frame(3.5, 'open é.mp4'))).toBe(200);
  expect(await thumb(frame(3.5, 'secret.mp4'))).toBe(403);
});

test('covers and avatars of Library posts are served, unless a Vault file has them too', async () => {
  const at = (name) => `/api/media/media-thumbs/${encodeURIComponent(name)}`;
  const names = ['open-cover é.jpg', 'shared-avatar.jpg', 'secret-cover.jpg', 'gone-cover.jpg'];
  draw(...names);
  const authorAvatarUrl = at('shared-avatar.jpg');
  mediaMeta.setMediaMeta('open é.mp4', { coverUrl: at('open-cover é.jpg'), authorAvatarUrl });
  mediaMeta.setMediaMeta('secret.mp4', { coverUrl: at('secret-cover.jpg'), authorAvatarUrl });
  const answers = [];
  for (const name of names) answers.push(await thumb(encodeURIComponent(name)));
  expect(answers).toEqual([200, 403, 403, 403]);
});

test('moving a file into the Vault and out of it counts at once', async () => {
  draw(thumbFilename('open é.mp4'));
  expect(await thumb(thumbFilename('open é.mp4'))).toBe(200);
  toVault('open é.mp4');
  expect(await thumb(thumbFilename('open é.mp4'))).toBe(403);
  vaultStore.releaseFiles(['open é.mp4']);
  expect(await thumb(thumbFilename('open é.mp4'))).toBe(200);
});

test('a file that just arrived has its thumbnail without a change to the database', async () => {
  expect(await thumb(thumbFilename('new.mp4'))).toBe(403);
  addFile('new.mp4');
  draw(thumbFilename('new.mp4'));
  setSystemTime(Date.now() + 5000);
  try {
    expect(await thumb(thumbFilename('new.mp4'))).toBe(200);
  } finally {
    setSystemTime();
  }
});

// Every picture is checked while the Vault is locked, and a page asks for many.
// Reading the whole Vault for each held up the server for seconds (RC-210).
test('a page of pictures reads the Vault once, and again after any change to it', async () => {
  const grid = (name) => `/media-thumbs/${thumbFilename(name)}`;
  draw(thumbFilename('open é.mp4'), thumbFilename('secret.mp4'));
  const later = new Date(Date.now() + 60_000);
  for (const name of fs.readdirSync(mediaMeta.THUMBS_DIR))
    fs.utimesSync(path.join(mediaMeta.THUMBS_DIR, name), later, later);
  fs.writeFileSync(path.join(indexer.FACES_DIR, 'mix.jpg'), 'face_open');
  const open = encodeURIComponent('open é.mp4');
  const page = async () => {
    const answers = [];
    for (const target of [
      `/thumb/${open}`,
      '/thumb/secret.mp4',
      grid('open é.mp4'),
      grid('secret.mp4'),
      '/face/face_open.jpg',
      '/face/face_secret.jpg',
      '/face/mix.jpg',
    ])
      answers.push(await status(target));
    return answers;
  };
  const before = [302, 403, 200, 403, 200, 403, 200];
  expect(await page()).toEqual(before);

  const read = store.importJson;
  let reads = 0;
  store.importJson = (namespace, ...rest) => {
    if (namespace === 'vault') reads++;
    return read(namespace, ...rest);
  };
  try {
    for (let i = 0; i < 5; i++) expect(await page()).toEqual(before);
    expect(reads).toBe(0);
  } finally {
    store.importJson = read;
  }

  toVault('open é.mp4');
  expect(await page()).toEqual([403, 403, 403, 403, 403, 403, 403]);
  vaultStore.releaseFiles(['open é.mp4']);
  expect(await page()).toEqual(before);
  vaultStore.setPersonMembership('mix', 'Mix', [], true);
  expect((await page()).at(-1)).toBe(403);
});
