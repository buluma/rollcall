import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-person-links-'));
const root = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = root;
fs.mkdirSync(root);
const store = require('../lib/sqliteStore');
const vaultStore = require('../lib/vaultStore');
const mediaMeta = require('../lib/mediaMeta');
const sidecar = require('../lib/faceSidecarClient');
const indexer = require('../lib/faceIndexer');
const auth = require('../lib/auth');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS, scanMediaDir } = require('../lib/mediaScanner');
const express = require('express');
const sharp = require('sharp');
const request = require('../tests/helpers/nativeFetchRequest');
const { loadIndex, saveIndex } = indexer._private;

const url = (name) => `/media-files/${name}`;
const vector = (axis) => {
  const embedding = new Array(512).fill(0);
  embedding[axis] = 1;
  return embedding;
};
// Decodable, so cropping the detected faces works.
const image = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#888' } })
  .jpeg()
  .toBuffer();
// The axes of the faces the fake detector finds in the next scanned files.
let detections = [];
spyOn(sidecar, 'health').mockImplementation(async () => ({ ok: true }));
spyOn(sidecar, 'detectFaces').mockImplementation(async () => ({
  ok: true,
  faces: (detections.shift() || []).map((axis) => ({
    x: 0,
    y: 0,
    w: 10,
    h: 10,
    score: 0.9,
    embedding: vector(axis),
  })),
}));
// Faces with the same vector are one cluster.
spyOn(sidecar, 'clusterFaces').mockImplementation(async (faces) => {
  const groups = new Map();
  faces.forEach((face, idx) => {
    const key = face.embedding.indexOf(Math.max(...face.embedding));
    groups.set(key, [...(groups.get(key) || []), idx]);
  });
  return {
    ok: true,
    noise: [],
    clusters: [...groups.values()].map((memberIdxs) => ({
      memberIdxs,
      centroid: faces[memberIdxs[0]].embedding,
      faceCount: memberIdxs.length,
    })),
  };
});

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

function face(id, file, personId, axis) {
  return { id, mediaUrl: url(file), personId, embedding: vector(axis), qualityScore: 1 };
}

const scan = (...files) =>
  indexer.buildIndex(files.map((file) => ({ url: url(file), type: 'image' })));
const byName = (name) => indexer.getPersons().find((person) => person.name === name);
const people = () =>
  indexer
    .getPersons()
    .map((person) => person.name)
    .sort();

beforeEach(() => {
  store.remove('face-index');
  store.remove('vault');
  detections = [];
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root);
  for (const file of ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'])
    fs.writeFileSync(path.join(root, file), image);
  saveIndex({
    faces: [face('f1', 'a.jpg', 'ann', 0)],
    persons: [
      { id: 'ann', name: 'Ann', nameSource: 'custom', mediaUrls: [url('a.jpg')], faceCount: 1 },
    ].map((person) => ({ ...person, centroid: vector(0) })),
    indexed: [],
    indexedUrls: [],
  });
});

test('creates a named person from a file without faces', () => {
  const result = indexer.createPerson('Sassy', url('b.jpg'));
  expect(result).toMatchObject({ ok: true, person: { name: 'Sassy', slug: 'sassy' } });
  expect(byName('Sassy')).toMatchObject({
    id: result.person.id,
    count: 0,
    mediaUrls: [url('b.jpg')],
    faceUrl: '/api/media/no-face.svg',
    isUnidentified: false,
  });
  expect(indexer.getPersonWithFaces(result.person.id)).toMatchObject({ count: 0, faces: [] });
  expect(byName('Ann').mediaUrls).toEqual([url('a.jpg')]);
});

test('creates the first person of an empty index', () => {
  store.remove('face-index');
  expect(indexer.createPerson('Sassy', url('b.jpg')).ok).toBe(true);
  expect(people()).toEqual(['Sassy']);
});

test('refuses a missing file', () => {
  expect(indexer.createPerson('Sassy', url('gone.jpg'))).toMatchObject({ ok: false, status: 404 });
  expect(people()).toEqual(['Ann']);
});

test('refuses to write over an index that needs a rebuild', () => {
  store.patchFaceIndex({ version: 1 });
  expect(indexer.createPerson('Sassy', url('b.jpg'))).toMatchObject({ ok: false, status: 409 });
  expect(store.readFaceIndex(['persons']).persons).toHaveLength(1);
});

test('a hand-made person survives scans, with and without other faces in the index', async () => {
  indexer.createPerson('Sassy', url('b.jpg'));
  detections = [[1]];
  await scan('c.jpg');
  expect(people()).toEqual(['Ann', 'Person 1', 'Sassy']);
  expect(byName('Sassy').mediaUrls).toEqual([url('b.jpg')]);

  store.remove('face-index');
  indexer.createPerson('Sassy', url('b.jpg'));
  detections = [[]];
  await scan('b.jpg');
  expect(people()).toEqual(['Sassy']);
});

test('the only new face in a linked file belongs to the hand-made person', async () => {
  const { person } = indexer.createPerson('Sassy', url('b.jpg'));
  detections = [[1]];
  await scan('b.jpg');
  expect(people()).toEqual(['Ann', 'Sassy']);
  expect(byName('Sassy')).toMatchObject({ id: person.id, count: 1 });

  // From here on they match new files by their face, like anyone else.
  detections = [[1]];
  await scan('c.jpg');
  expect(byName('Sassy').mediaUrls.sort()).toEqual([url('b.jpg'), url('c.jpg')]);
});

test('two new faces in a linked file are not guessed onto the hand-made person', async () => {
  indexer.createPerson('Sassy', url('b.jpg'));
  detections = [[1, 2]];
  await scan('b.jpg');
  expect(people()).toEqual(['Ann', 'Person 1', 'Person 2', 'Sassy']);
  expect(byName('Sassy').count).toBe(0);
});

test("a known person's face in a linked file stays theirs", async () => {
  indexer.createPerson('Sassy', url('b.jpg'));
  detections = [[0]];
  await scan('b.jpg');
  expect(people()).toEqual(['Ann', 'Sassy']);
  expect(byName('Ann').mediaUrls.sort()).toEqual([url('a.jpg'), url('b.jpg')]);
  expect(byName('Sassy').count).toBe(0);
});

test('linked files do not let a stranger take over an existing person', async () => {
  indexer.linkPersonMedia('ann', url('b.jpg'));
  indexer.linkPersonMedia('ann', url('c.jpg'));
  detections = [[1], [1]];
  // The stranger's cluster comes first, before Ann's own is matched.
  sidecar.clusterFaces.mockImplementationOnce(async () => ({
    ok: true,
    noise: [],
    clusters: [[1, 2], [0]].map((memberIdxs, axis) => ({
      memberIdxs,
      centroid: vector(axis ? 0 : 1),
      faceCount: memberIdxs.length,
    })),
  }));
  await scan('b.jpg', 'c.jpg');
  expect(people()).toEqual(['Ann', 'Person 1']);
  expect(byName('Ann')).toMatchObject({ id: 'ann', count: 1 });
  expect(byName('Ann').mediaUrls.sort()).toEqual([url('a.jpg'), url('b.jpg'), url('c.jpg')]);
});

test('linked files do not weigh against an existing person whose faces shifted', async () => {
  indexer.linkPersonMedia('ann', url('b.jpg'));
  indexer.linkPersonMedia('ann', url('c.jpg'));
  const index = loadIndex();
  // Out of reach of the distance check, so only their own file can match them.
  index.persons[0].centroid = vector(5);
  index.faces[0].embedding = vector(0);
  saveIndex(index);
  detections = [[1]];
  await scan('d.jpg');
  expect(byName('Ann')).toMatchObject({ id: 'ann', count: 1 });
});

test('losing the last face keeps a person who still has linked files', () => {
  indexer.linkPersonMedia('ann', url('b.jpg'));
  expect(indexer.rejectFace('f1')).toBe(true);
  expect(byName('Ann')).toMatchObject({
    count: 0,
    mediaUrls: [url('b.jpg')],
    faceUrl: '/api/media/no-face.svg',
  });
});

test('moving the last face away keeps a person who still has linked files', () => {
  indexer.linkPersonMedia('ann', url('b.jpg'));
  const { person } = indexer.createPerson('Sassy', url('c.jpg'));
  expect(indexer.reassignFace('f1', person.id)).toBe(true);
  expect(byName('Ann')).toMatchObject({ count: 0, mediaUrls: [url('b.jpg')] });
  expect(byName('Sassy').mediaUrls.sort()).toEqual([url('a.jpg'), url('c.jpg')]);
});

test('deleting files drops their links, and the person with their last file', () => {
  const { person } = indexer.createPerson('Sassy', url('b.jpg'));
  indexer.linkPersonMedia(person.id, url('c.jpg'));
  indexer.deleteMediaFile(url('b.jpg'));
  expect(byName('Sassy')).toMatchObject({
    mediaUrls: [url('c.jpg')],
    faceUrl: '/api/media/no-face.svg',
  });
  indexer.deleteMediaFile(url('c.jpg'));
  expect(people()).toEqual(['Ann']);
});

test('a scan drops links to files that vanished from disk', async () => {
  const { person } = indexer.createPerson('Sassy', url('b.jpg'));
  indexer.linkPersonMedia(person.id, url('c.jpg'));
  fs.rmSync(path.join(root, 'b.jpg'));
  await scan();
  expect(byName('Sassy').mediaUrls).toEqual([url('c.jpg')]);
  fs.rmSync(path.join(root, 'c.jpg'));
  detections = [[1]];
  await scan('d.jpg');
  expect(people()).toEqual(['Ann', 'Person 1']);
});

test('merging carries linked files in both directions', async () => {
  const sassy = indexer.createPerson('Sassy', url('b.jpg')).person;
  const twin = indexer.createPerson('Twin', url('c.jpg')).person;
  expect(indexer.mergePerson(twin.id, sassy.id)).toBe(true);
  expect(byName('Sassy')).toMatchObject({
    count: 0,
    mediaUrls: [url('b.jpg'), url('c.jpg')],
    faceUrl: '/api/media/no-face.svg',
  });
  expect(indexer.mergePerson(sassy.id, 'ann')).toBe(true);
  detections = [[1]];
  await scan('d.jpg');
  expect(people()).toEqual(['Ann', 'Person 1']);
  expect(byName('Ann').mediaUrls.sort()).toEqual([url('a.jpg'), url('b.jpg'), url('c.jpg')]);
});

test('a person created while a scan is clustering is not lost', async () => {
  detections = [[1]];
  sidecar.clusterFaces.mockImplementationOnce(async () => {
    indexer.createPerson('Sassy', url('b.jpg'));
    return { ok: true, clusters: [], noise: [0, 1] };
  });
  await scan('c.jpg');
  expect(people()).toEqual(['Ann', 'Person 1', 'Sassy']);
});

test('a file linked while a scan is clustering is not lost', async () => {
  detections = [[1]];
  sidecar.clusterFaces.mockImplementationOnce(async () => {
    indexer.linkPersonMedia('ann', url('b.jpg'));
    return { ok: true, clusters: [], noise: [0, 1] };
  });
  await scan('c.jpg');
  expect(byName('Ann').mediaUrls.sort()).toEqual([url('a.jpg'), url('b.jpg')]);
});

test('unlinking keeps files with their face and removes a person left with nothing', () => {
  indexer.linkPersonMedia('ann', url('a.jpg'));
  expect(indexer.unlinkPersonMedia('ann', url('a.jpg'))).toEqual({ ok: true, removed: false });
  expect(byName('Ann').mediaUrls).toEqual([url('a.jpg')]);
  expect(indexer.unlinkPersonMedia('ann', url('a.jpg'))).toMatchObject({ ok: false });

  const { person } = indexer.createPerson('Sassy', url('b.jpg'));
  indexer.toggleFavoritePerson(person.id);
  expect(indexer.unlinkPersonMedia(person.id, url('b.jpg'))).toEqual({ ok: true, removed: true });
  expect(people()).toEqual(['Ann']);
  expect(indexer.getFavoritePersonIds()).toEqual([]);
});

const SECRET = 'person-links-secret';
const app = express();
app.use(express.json());
app.use(
  createFaceRoutes({
    ...indexer,
    mediaDataDir: root,
    scanMediaDir,
    mediaExts: MEDIA_EXTS,
    facesBuildIndex: indexer.buildIndex,
    facesStatus: indexer.getStatus,
    vaultConfigured: true,
    vaultSessionSecret: SECRET,
  }),
);
const unlocked = { cookie: `rollcall_vault_session=${auth.signSession(SECRET)}` };
const call = (method, target, headers = {}) => {
  const pending = request(app)[method](target);
  for (const [name, value] of Object.entries(headers)) pending.set(name, value);
  return pending;
};
async function until(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error('condition not met');
}
function vaultFile(name) {
  return vaultStore.createItem({
    storageName: name,
    originalName: name,
    type: 'image',
    size: 5,
    sha256: name,
  });
}

test('the routes create, extend and undo a person from Vault files', async () => {
  vaultFile('b.jpg');
  vaultFile('c.jpg');
  const created = await call('post', '/persons', unlocked).send({
    name: '  Sassy ',
    url: url('b.jpg'),
  });
  expect(created.status).toBe(201);
  // Slugs stay reserved after a person is gone, so earlier tests may hold 'sassy'.
  expect(created.body.person).toEqual({
    id: expect.any(String),
    name: 'Sassy',
    slug: expect.stringMatching(/^sassy/),
  });
  const { id, slug } = created.body.person;

  const linked = await call('post', `/persons/${id}/media`, unlocked).send({ url: url('c.jpg') });
  expect(linked.status).toBe(200);
  const faces = `/media-faces?url=${encodeURIComponent(url('c.jpg'))}`;
  expect((await call('get', faces, unlocked)).body.persons).toEqual([
    { id, name: 'Sassy', slug, faceUrl: '/api/media/no-face.svg', linked: true },
  ]);
  // Someone made by hand is not a one-off detection, so the filter for those keeps them.
  const listed = await call('get', '/persons?minCount=2', unlocked);
  expect(listed.body.persons.map((person) => person.name)).toEqual(['Sassy']);

  const removed = await call('delete', `/persons/${id}/media`, unlocked).send({
    url: url('c.jpg'),
  });
  expect(removed.body).toEqual({ success: true, removed: false });
  expect((await call('get', faces, unlocked)).body.persons).toEqual([]);
});

test('a person made from Vault files is hidden while the Vault is locked', async () => {
  vaultFile('b.jpg');
  await call('post', '/persons', unlocked).send({ name: 'Sassy', url: url('b.jpg') });
  const names = async (target, headers) =>
    (await call('get', target, headers)).body.persons.map((person) => person.name);
  expect(await names('/persons', unlocked)).toEqual(['Ann', 'Sassy']);
  expect(await names('/persons')).toEqual(['Ann']);
  expect(await names('/persons-names')).toEqual(['Ann']);

  // Nor does a visible person give away that some of their files are in it.
  vaultFile('c.jpg');
  await call('post', '/persons/ann/media', unlocked).send({ url: url('c.jpg') });
  expect((await call('get', '/persons')).body.persons[0]).not.toHaveProperty('hasLinkedMedia');
  expect(await names('/persons?minCount=2')).toEqual([]);
});

test('while locked, no response names the Vault files of a visible person', async () => {
  vaultFile('b.jpg');
  const { person } = indexer.createPerson('Sassy', url('b.jpg'));
  indexer.linkPersonMedia(person.id, url('c.jpg'));
  const targets = [
    '/persons',
    '/persons-names',
    `/persons/${person.id}`,
    `/media-faces?url=${encodeURIComponent(url('c.jpg'))}`,
  ];
  for (const target of targets) {
    const text = JSON.stringify((await call('get', target)).body);
    expect(text).toContain('Sassy');
    expect(text).not.toContain('b.jpg');
    if (target === '/persons' || target === '/persons-names')
      expect(text).toContain('/api/media/no-face.svg');
  }
  const { body } = await call('get', `/persons/${person.id}`, unlocked);
  expect(JSON.stringify(body)).toContain('b.jpg');
});

test('while locked, a person with only Vault files cannot be opened or changed', async () => {
  vaultFile('b.jpg');
  const { person } = indexer.createPerson('Sassy', url('b.jpg'));
  // A slug is guessable, so it must answer like a name that does not exist.
  const bySlug = await call('get', `/persons/${person.slug}?by=path`);
  const unknown = await call('get', '/persons/nobody?by=path');
  expect([bySlug.status, bySlug.body]).toEqual([unknown.status, unknown.body]);
  const target = `/persons/${person.id}`;
  expect((await call('get', target)).status).toBe(403);
  expect((await call('patch', target).send({ name: 'Other' })).status).toBe(403);
  expect((await call('patch', target).send({ mergeInto: 'ann' })).status).toBe(403);
  expect((await call('patch', '/persons/ann').send({ mergeInto: person.id })).status).toBe(403);
  expect((await call('delete', target)).status).toBe(403);
  expect(people()).toEqual(['Ann', 'Sassy']);

  expect((await call('get', `/persons/${person.slug}?by=path`, unlocked)).status).toBe(200);
  expect((await call('patch', target, unlocked).send({ name: 'Other' })).status).toBe(200);
  expect((await call('delete', target, unlocked)).status).toBe(200);
});

test('while locked, faces in the Vault or of hidden people cannot be changed', async () => {
  vaultFile('b.jpg');
  const index = loadIndex();
  index.faces.push(
    { ...face('f2', 'b.jpg', 'ann', 0), pinnedPersonId: 'ann' },
    face('f3', 'b.jpg', 'hidden', 1),
  );
  index.persons[0].mediaUrls.push(url('b.jpg'));
  index.persons.push({
    id: 'hidden',
    name: 'Hidden',
    nameSource: 'custom',
    mediaUrls: [url('b.jpg')],
    faceCount: 1,
    centroid: vector(1),
  });
  saveIndex(index);
  const before = JSON.stringify(loadIndex());

  for (const id of ['f2', 'f3']) {
    for (const body of [{ personId: 'ann' }, { unpin: true }, { setCover: true }])
      expect((await call('patch', `/faces/${id}`).send(body)).status).toBe(403);
    expect((await call('delete', `/faces/${id}`)).status).toBe(403);
  }
  // Nor can a visible face be moved onto someone the locked lists leave out.
  expect((await call('patch', '/faces/f1').send({ personId: 'hidden' })).status).toBe(403);
  expect(JSON.stringify(loadIndex())).toBe(before);

  expect((await call('patch', '/faces/f1').send({ setCover: true })).status).toBe(200);
  expect((await call('delete', '/faces/nobody')).status).toBe(404);
  expect((await call('patch', '/faces/f2', unlocked).send({ unpin: true })).status).toBe(200);
  expect((await call('patch', '/faces/f3', unlocked).send({ personId: 'ann' })).status).toBe(200);
  expect((await call('delete', '/faces/f2', unlocked)).status).toBe(200);
});

// Older Vault data can hold two active records for one path.
test('a released record does not unlock a face whose file is still in the Vault', async () => {
  const released = vaultFile('a.jpg');
  const vault = store.get('vault');
  vault.items.twin = { ...released, id: 'twin' };
  Object.assign(vault.items[released.id], { standalone: false, excludedFromPersonVault: true });
  store.set('vault', vault);
  indexer.linkPersonMedia('ann', url('c.jpg'));
  expect((await call('delete', '/faces/f1')).status).toBe(403);
});

test('the routes need an unlocked Vault, a Vault file and a name', async () => {
  vaultFile('b.jpg');
  const body = { name: 'Sassy', url: url('b.jpg') };
  expect((await call('post', '/persons').send(body)).status).toBe(403);
  expect((await call('post', '/persons/ann/media').send(body)).status).toBe(403);
  expect((await call('delete', '/persons/ann/media').send(body)).status).toBe(403);
  for (const bad of [
    { ...body, name: ' ' },
    { ...body, name: 5 },
    { ...body, url: undefined },
    { ...body, url: '/media-files/../secret.jpg' },
    { ...body, url: url('c.jpg') },
  ])
    expect((await call('post', '/persons', unlocked).send(bad)).status).toBe(400);
  expect((await call('post', '/persons/nobody/media', unlocked).send(body)).status).toBe(404);
  expect((await call('delete', '/persons/ann/media', unlocked).send(body)).status).toBe(404);
  expect(people()).toEqual(['Ann']);
});

test('the last file of a person in the Vault cannot be unlinked from under them', async () => {
  vaultFile('b.jpg');
  const { person } = indexer.createPerson('Sassy', url('b.jpg'));
  vaultStore.setPersonMembership(person.id, 'Sassy', [], true);
  const res = await call('delete', `/persons/${person.id}/media`, unlocked).send({
    url: url('b.jpg'),
  });
  expect(res.status).toBe(409);
  expect(people()).toEqual(['Ann', 'Sassy']);
});

test('linking does not label a file as indexed before a scan reads it', () => {
  const item = vaultFile('b.jpg');
  const { person } = indexer.createPerson('Sassy', url('b.jpg'));
  vaultStore.setPersonMembership(person.id, 'Sassy', [{ storageName: 'b.jpg', size: 5 }], true);
  saveIndex(loadIndex());
  expect(vaultStore.list().find(({ id }) => id === item.id).indexStatus).toBe('queued');
});

describe('files from a known account', () => {
  const ana = { id: 'ana', name: 'Ana', nameSource: 'custom', identityHandle: '@ana' };
  const withAccount = (person = {}) => {
    const index = loadIndex();
    Object.assign(index.persons[0], ana, person);
    index.faces[0].personId = 'ana';
    index.faces[0].sourceHandle = '@ana';
    saveIndex(index);
  };

  test("join the account's person without a face", () => {
    withAccount();
    expect(indexer.linkAccountMedia('@ana', [url('a.jpg'), url('b.jpg')])).toEqual({
      ok: true,
      personId: 'ana',
      created: false,
      linked: [url('b.jpg')],
    });
    expect(people()).toEqual(['Ana']);
    expect(byName('Ana')).toMatchObject({ count: 1, mediaUrls: [url('a.jpg'), url('b.jpg')] });
    // A file they were already found in is not marked as added separately.
    expect(loadIndex().persons[0].linkedMediaUrls).toEqual([url('b.jpg')]);
  });

  test('join the person an account was merged into', () => {
    withAccount({ mergedHandleAliases: ['@ana.old'] });
    indexer.linkAccountMedia('@ana.old', [url('b.jpg')]);
    expect(people()).toEqual(['Ana']);
    expect(byName('Ana').mediaUrls).toContain(url('b.jpg'));
  });

  test('make a person for an account that has none, whom later faces join', async () => {
    const { personId } = indexer.linkAccountMedia('@new', [url('b.jpg'), url('c.jpg')]);
    expect(byName('@new')).toMatchObject({
      id: personId,
      count: 0,
      mediaUrls: [url('b.jpg'), url('c.jpg')],
      faceUrl: '/api/media/no-face.svg',
    });

    detections = [[1]];
    await indexer.buildIndex([{ url: url('d.jpg'), type: 'image', sourceHandle: '@new' }]);
    expect(people()).toEqual(['@new', 'Ann']);
    expect(byName('@new')).toMatchObject({ id: personId, count: 1 });
    expect(byName('@new').mediaUrls.sort()).toEqual(['b.jpg', 'c.jpg', 'd.jpg'].map(url));
  });

  test('go to the Vault with a person who is in it, unless they were taken out', () => {
    withAccount({ mergedHandleAliases: ['@ana.old'] });
    vaultStore.setPersonMembership('ana', 'Ana', [{ storageName: 'a.jpg' }], true, ['@ana']);
    indexer.linkAccountMedia('@ana.old', [url('b.jpg')]);
    expect(vaultStore.isVaulted('b.jpg')).toBe(true);

    vaultStore.releaseFiles(['b.jpg']);
    indexer.linkAccountMedia('@ana.old', [url('b.jpg'), url('c.jpg')]);
    expect(vaultStore.isVaulted('b.jpg')).toBe(false);
    expect(vaultStore.isVaulted('c.jpg')).toBe(true);
  });

  test('change nothing when they are missing, already there, or the index needs a rebuild', () => {
    withAccount();
    expect(indexer.linkAccountMedia('@ana', [url('a.jpg')]).linked).toEqual([]);
    expect(indexer.linkAccountMedia('@new', [url('gone.jpg')])).toMatchObject({ linked: [] });
    expect(people()).toEqual(['Ana']);
    store.patchFaceIndex({ version: 1 });
    expect(indexer.linkAccountMedia('@new', [url('b.jpg')])).toMatchObject({ ok: false });
    expect(store.readFaceIndex(['persons']).persons).toHaveLength(1);
  });
});

test('an uploaded file without a face appears on its account, and stays removed', async () => {
  const profile = async () =>
    (await call('get', '/persons', unlocked)).body.persons.find(
      ({ name }) => name === '@demo.room',
    );
  // Not a copy of a file the library already has, which would be used instead.
  const backView = await sharp(image).negate().jpeg().toBuffer();
  const upload = await call('post', '/upload', unlocked)
    .field('handle', 'demo.room')
    .attach('files', backView, 'back.jpg');
  expect(upload.status).toBe(201);
  const [{ url: uploaded }] = upload.body.uploaded;
  await until(async () => (await profile()) !== undefined);
  expect((await profile()).mediaUrls).toEqual([uploaded]);
  expect((await call('get', '/persons')).body.persons.map(({ name }) => name)).toEqual(['Ann']);

  const { id } = await profile();
  indexer.linkPersonMedia(id, url('b.jpg'));
  await call('delete', `/persons/${id}/media`, unlocked).send({ url: uploaded });
  await call('post', '/index-faces', unlocked);
  await until(() => !indexer.getStatus().running);
  expect((await profile()).mediaUrls).toEqual([url('b.jpg')]);
});

test('the backfill script adds sent files to their account, only with --apply', () => {
  const sent = { method: 'photo-set', arrivedAt: 1 };
  mediaMeta.setMediaMeta('b.jpg', { authorHandle: '@demo.room', provenance: sent });
  mediaMeta.setMediaMeta('gone.jpg', { authorHandle: '@demo.room', provenance: sent });
  mediaMeta.setMediaMeta('c.jpg', {
    authorHandle: '@dancer',
    provenance: { method: 'tiktok-download', arrivedAt: 1 },
  });
  const run = (...args) =>
    execFileSync('bun', [path.join(import.meta.dir, '../scripts/link-account-media.js'), ...args], {
      env: { ...process.env, ROLLCALL_DATA_DIR: data, ROLLCALL_MEDIA_DIR: root },
      encoding: 'utf8',
    });

  expect(run()).toContain('@demo.room: 1 file(s), new person');
  expect(people()).toEqual(['Ann']);

  expect(run('--apply')).toContain('Added 1 file(s) to 1 person(s), 1 of them new');
  expect(byName('@demo.room').mediaUrls).toEqual([url('b.jpg')]);
  expect(run()).toContain('0 file(s)');
});

test('the backfill script adds downloads that are on nobody with --downloads', () => {
  for (const name of ['e.jpg', 'f.jpg', 'g.jpg'])
    fs.copyFileSync(path.join(root, 'b.jpg'), path.join(root, name));
  const from = (authorHandle) => ({
    authorHandle,
    provenance: { method: 'download', arrivedAt: 1 },
  });
  indexer.linkAccountMedia('@dancer', [url('c.jpg')]);
  mediaMeta.setMediaMeta('b.jpg', from('@dancer'));
  mediaMeta.setMediaMeta('gone.jpg', from('@dancer'));
  // Already on someone: stays there and is not added to the account as well.
  mediaMeta.setMediaMeta('d.jpg', from('@dancer'));
  indexer.linkPersonMedia(byName('Ann').id, url('d.jpg'));
  // An account without a person whose other file is on someone, as after a rename.
  mediaMeta.setMediaMeta('e.jpg', from('@renamed'));
  mediaMeta.setMediaMeta('f.jpg', from('@renamed'));
  indexer.linkPersonMedia(byName('Ann').id, url('e.jpg'));
  mediaMeta.setMediaMeta('g.jpg', { ...from('@sent'), provenance: { method: 'photo-set' } });
  const annsFiles = byName('Ann').mediaUrls;
  const run = (...args) =>
    execFileSync('bun', [path.join(import.meta.dir, '../scripts/link-account-media.js'), ...args], {
      env: { ...process.env, ROLLCALL_DATA_DIR: data, ROLLCALL_MEDIA_DIR: root },
      encoding: 'utf8',
    });

  const report = run('--downloads');
  expect(report).toContain('@dancer: 1 file(s), joins @dancer');
  expect(report).toContain('@renamed: 1 file(s) left out');
  expect(report).toContain('Would add 2 file(s) to 2 person(s), 1 of them new');
  expect(people()).toEqual(['@dancer', 'Ann']);

  expect(run('--downloads', '--apply')).toContain('Added 2 file(s) to 2 person(s)');
  expect(byName('@dancer').mediaUrls).toEqual([url('c.jpg'), url('b.jpg')]);
  expect(byName('@sent').mediaUrls).toEqual([url('g.jpg')]);
  expect(byName('@renamed')).toBeUndefined();
  expect(byName('Ann').mediaUrls).toEqual(annsFiles);
  expect(run('--downloads')).toContain('Would add 0 file(s)');
});
