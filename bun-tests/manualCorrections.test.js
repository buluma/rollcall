import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

// Every manual correction, taken through everything that can make the index
// forget it: new faces to group, a full reset, and a file that went missing
// for one scan (RC-154).

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-corrections-'));
const root = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = root;
process.env.ROLLCALL_CLUSTER_EPSILON = '0.98';
fs.mkdirSync(root);
const store = require('../lib/sqliteStore');
const sidecar = require('../lib/faceSidecarClient');
const indexer = require('../lib/faceIndexer');
const faceCorrections = require('../lib/faceCorrections');
const vaultStore = require('../lib/vaultStore');
const sharp = require('sharp');
const { faceVector } = require('../tests/helpers/faceVector');

const url = (file) => `/media-files/${file}.jpg`;
const image = await sharp({ create: { width: 90, height: 40, channels: 3, background: '#888' } })
  .jpeg()
  .toBuffer();

// What the fake detector finds in each file: who, and how clear the face is.
// The first face is on the left, the second in the middle, the third on the right.
let pictures;
const ANN = 10,
  BOB = 20,
  CAT = 30,
  DAN = 40,
  EVE = 50;
const handles = { c1: '@cat', c2: '@cat', d1: '@dan' };

spyOn(sidecar, 'health').mockImplementation(async () => ({ ok: true }));
spyOn(sidecar, 'detectFaces').mockImplementation(async (file) => ({
  ok: true,
  faces: pictures[path.basename(file, '.jpg')].map(([who, score = 0.8], i) => ({
    x: 30 * i,
    y: 5,
    w: 20,
    h: 20,
    score,
    embedding: who.length ? who : faceVector(who),
  })),
}));
// Everyone within reach of anyone in the group joins it, as DBSCAN does.
spyOn(sidecar, 'clusterFaces').mockImplementation(async (faces) => {
  const group = faces.map((_, i) => i);
  const find = (i) => (group[i] === i ? i : find(group[i]));
  const near = (a, b) => Math.hypot(...a.map((value, i) => value - b[i])) <= 0.98;
  faces.forEach((face, i) => {
    for (let j = 0; j < i; j++)
      if (near([...face.embedding], faces[j].embedding)) group[find(i)] = find(j);
  });
  const members = Map.groupBy(faces.keys(), find);
  return {
    ok: true,
    noise: [...members.values()].filter((idxs) => idxs.length === 1).flat(),
    clusters: [...members.values()]
      .filter((idxs) => idxs.length > 1)
      .sort((a, b) => b.length - a.length)
      .map((memberIdxs) => ({
        memberIdxs,
        faceCount: memberIdxs.length,
        centroid: Array.from({ length: 512 }, (_, axis) =>
          memberIdxs.reduce((sum, i) => sum + faces[i].embedding[axis] / memberIdxs.length, 0),
        ),
      })),
  };
});

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

function add(file, ...faces) {
  pictures[file] = faces;
  fs.writeFileSync(path.join(root, `${file}.jpg`), image);
}
async function scan(files = Object.keys(pictures)) {
  const list = files
    .filter((file) => fs.existsSync(path.join(root, `${file}.jpg`)))
    .map((file) => ({ url: url(file), type: 'image', sourceHandle: handles[file] || null }));
  const result = await indexer.buildIndex(list);
  return result;
}
const people = () => indexer.getPersons();
const person = (id) => indexer.getPersonWithFaces(id);
const owner = (file, index = 0) => faceIn(file, index)?.personId;
const faceIn = (file, index = 0) =>
  indexer._private
    .loadIndex()
    .faces.filter((face) => face.mediaUrl === url(file))
    .sort((a, b) => a.x - b.x)[index];

beforeEach(async () => {
  store.remove('face-index');
  store.remove('face-corrections');
  store.remove('vault');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root);
  pictures = {};
  add('a1', [ANN, 0.7]);
  add('a2', [ANN + 0.1, 0.95]);
  add('b1', [BOB]);
  add('b2', [BOB + 0.1]);
  add('c1', [CAT]);
  add('c2', [CAT + 0.1]);
  add('d1', [DAN]);
  add('empty');
  expect(await scan()).toMatchObject({ ok: true });
});

const events = {
  'new faces': async () => {
    add('stranger', [EVE]);
    await scan(['stranger']);
  },
  'a full reset': async () => {
    store.patchFaceIndex({ version: 1 });
    await scan();
  },
  'a missing file that came back': async (files) => {
    for (const file of files) fs.renameSync(path.join(root, `${file}.jpg`), path.join(data, file));
    add('stranger', [EVE]);
    await scan(['stranger']);
    for (const file of files) fs.renameSync(path.join(data, file), path.join(root, `${file}.jpg`));
    await scan();
  },
};

// Each makes a correction, names the files it is about, and says how to see
// that it still holds.
const corrections = {
  'a renamed person': () => {
    indexer.renamePerson(owner('a1'), 'Ann');
    return { files: ['a2'], holds: () => expect(person(owner('a2')).name).toBe('Ann') };
  },
  'two merged people': () => {
    const ann = owner('a1');
    indexer.mergePerson(owner('b1'), ann);
    return {
      files: ['b2'],
      holds: () =>
        expect(['a1', 'a2', 'b1', 'b2'].map((f) => owner(f))).toEqual(Array(4).fill(ann)),
    };
  },
  'two merged accounts': () => {
    const cat = owner('c1');
    indexer.mergePerson(owner('d1'), cat);
    return {
      files: ['d1'],
      holds: () => expect(['c1', 'd1'].map((f) => owner(f))).toEqual([cat, cat]),
    };
  },
  'a person merged into an account': () => {
    const cat = owner('c1');
    indexer.mergePerson(owner('b1'), cat);
    return {
      files: ['b2'],
      holds: () => expect(['b1', 'b2', 'c1'].map((f) => owner(f))).toEqual([cat, cat, cat]),
    };
  },
  'a moved face': () => {
    const ann = owner('a1');
    indexer.reassignFace(faceIn('b2').id, ann);
    return { files: ['b2'], holds: () => expect(owner('b2')).toBe(ann) };
  },
  'a face moved out of an account': () => {
    const ann = owner('a1');
    indexer.reassignFace(faceIn('c2').id, ann);
    return { files: ['c2'], holds: () => expect(owner('c2')).toBe(ann) };
  },
  'a rejected face': () => {
    indexer.rejectFace(faceIn('a2').id);
    return { files: ['a2'], holds: () => expect(faceIn('a2')).toBeUndefined() };
  },
  'a chosen cover': () => {
    indexer.setFaceCover(faceIn('a1').id);
    return {
      files: ['a1'],
      holds: () =>
        expect(person(owner('a1')).faces.find((face) => face.isCover)?.mediaUrl).toBe(url('a1')),
    };
  },
  'a pair kept separate': () => {
    const pair = [owner('a1'), owner('b1')];
    const key = [...pair].sort().join(':');
    indexer.dismissDuplicatePersonSuggestion(...pair);
    return {
      files: ['a2'],
      holds: () => {
        expect([owner('a1'), owner('b1')]).toEqual(pair);
        expect(indexer._private.loadIndex([]).ignoredDuplicatePairs).toEqual([key]);
      },
    };
  },
  'a favorite person': () => {
    indexer.toggleFavoritePerson(owner('a1'));
    return { files: ['a2'], holds: () => expect(person(owner('a1')).favorite).toBe(true) };
  },
  'a reviewed person': () => {
    indexer.setPersonQualityReviewed(owner('a1'), true);
    return {
      files: ['a2'],
      holds: () =>
        expect(people().find(({ id }) => id === owner('a1')).qualityReviewedAt).toBeTruthy(),
    };
  },
  'a reviewed account': () => {
    expect(indexer.setPersonQualityReviewed(owner('c1'), true)).toBe(true);
    return {
      files: ['c2'],
      holds: () =>
        expect(people().find(({ id }) => id === owner('c1')).qualityReviewedAt).toBeTruthy(),
    };
  },
  'faces split off as a new person': () => {
    const cat = owner('c1');
    const { person: made } = indexer.splitPerson(cat, [faceIn('c2').id], { name: 'Carl' });
    // Someone whose only file goes missing leaves the index, so give Carl another.
    indexer.reassignFace(faceIn('b2').id, made.id);
    return {
      files: ['c2'],
      holds: () => {
        expect([owner('c1'), owner('c2')]).toEqual([cat, made.id]);
        expect(person(made.id).name).toBe('Carl');
      },
    };
  },
  'faces confirmed to belong to someone': () => {
    expect(indexer.keepFaces(owner('a1'), [faceIn('a1').id, faceIn('a2').id])).toBe(true);
    return {
      files: ['a2'],
      holds: () => {
        expect(faceIn('a1').keptPersonId).toBe(owner('a1'));
        expect(faceIn('a2').keptPersonId).toBe(owner('a2'));
      },
    };
  },
  'a file added by hand': () => {
    const ann = owner('a1');
    indexer.linkPersonMedia(ann, url('empty'));
    return { files: ['a2'], holds: () => expect(person(ann).mediaUrls).toContain(url('empty')) };
  },
};

for (const [event, happen] of Object.entries(events)) {
  describe(`after ${event}`, () => {
    for (const [name, correct] of Object.entries(corrections)) {
      test(`${name} is kept`, async () => {
        const { files, holds } = correct();
        holds();
        await happen(files);
        holds();
      });
    }
  });
}

// Looks as much like one as like the other, so grouping joins both.
const between = (a, b) => faceVector(a).map((value, i) => (value + faceVector(b)[i]) / Math.SQRT2);

describe('when corrections and grouping disagree', () => {
  const add2 = (who, ...files) => files.forEach((file, i) => add(file, [who + i / 100]));
  const pairs = () => indexer._private.loadIndex([]).ignoredDuplicatePairs;

  test('people kept separate are not joined by a face between them', async () => {
    const [ann, bob] = [owner('a1'), owner('b1')];
    indexer.dismissDuplicatePersonSuggestion(ann, bob);
    add('mix', [between(ANN, BOB)]);
    await scan(['mix']);
    expect(['a1', 'a2', 'b1', 'b2'].map((file) => owner(file))).toEqual([ann, ann, bob, bob]);
    expect([ann, bob]).toContain(owner('mix'));
  });

  test('two named people are not joined by a face between them', async () => {
    const [ann, bob] = [owner('a1'), owner('b1')];
    indexer.renamePerson(ann, 'Ann');
    indexer.renamePerson(bob, 'Bob');
    add('mix', [between(ANN, BOB)]);
    await scan(['mix']);
    expect(['a1', 'a2', 'b1', 'b2'].map((file) => owner(file))).toEqual([ann, ann, bob, bob]);
    expect([person(ann).name, person(bob).name]).toEqual(['Ann', 'Bob']);
  });

  test('a named person keeps their name when a larger unnamed one joins them', async () => {
    const ann = owner('a1');
    indexer.renamePerson(ann, 'Ann');
    add2(BOB + 0.2, 'b3', 'b4', 'b5');
    await scan(['b3', 'b4', 'b5']);
    add('mix', [between(ANN, BOB)]);
    await scan(['mix']);
    expect(owner('a1')).toBe(ann);
    expect(person(ann).name).toBe('Ann');
  });

  test('a merge takes over who was kept separate, and beats an older "keep separate"', async () => {
    const [ann, bob, cat] = [owner('a1'), owner('b1'), owner('c1')];
    indexer.dismissDuplicatePersonSuggestion(bob, cat);
    indexer.dismissDuplicatePersonSuggestion(ann, bob);
    indexer.mergePerson(bob, ann);
    expect(pairs()).toEqual([[ann, cat].sort().join(':')]);
    await events['new faces']();
    expect(['a1', 'b1'].map((file) => owner(file))).toEqual([ann, ann]);
  });

  test('a face moved twice stays where it was moved last', async () => {
    const [bob, cat] = [owner('b1'), owner('c1')];
    indexer.reassignFace(faceIn('a2').id, bob);
    indexer.reassignFace(faceIn('a2').id, cat);
    for (const happen of Object.values(events)) await happen(['a2']);
    expect(owner('a2')).toBe(cat);
  });

  test('a face moved and then rejected stays away', async () => {
    indexer.reassignFace(faceIn('a2').id, owner('b1'));
    indexer.rejectFace(faceIn('a2').id);
    await events['a full reset']();
    expect(faceIn('a2')).toBeUndefined();
  });

  test('an unpinned face is grouped again after a reset', async () => {
    const [ann, bob] = [owner('a1'), owner('b1')];
    indexer.reassignFace(faceIn('a2').id, bob);
    indexer.unpinFace(faceIn('a2').id);
    await events['a full reset']();
    expect(owner('a2')).toBe(ann);
  });
});

describe('a correction covers only its own face', () => {
  test('rejecting one of three faces keeps the others', async () => {
    add('group', [ANN], [BOB], [EVE]);
    await scan(['group']);
    indexer.rejectFace(faceIn('group', 1).id);
    await events['a full reset']();
    expect([owner('group'), owner('group', 1)]).toEqual([owner('a1'), owner('group', 1)]);
    expect(faceIn('group', 1).x).toBe(60);
    expect(faceIn('group', 2)).toBeUndefined();
  });

  test('in a video, only the face in the same frame', () => {
    const face = (id, frameSec) => ({ id, mediaUrl: url('v'), frameSec, x: 5, y: 5, w: 20, h: 20 });
    faceCorrections.rememberRejected(face('old', 4.5));
    const { faces, rejected } = faceCorrections.applyCorrections(
      [face('start', 0), face('middle', 4.51), face('end', 9)],
      [],
      [],
    );
    expect(faces.map(({ id }) => id)).toEqual(['start', 'end']);
    expect(rejected.map(({ id }) => id)).toEqual(['middle']);
  });

  test('a file deleted in Rollcall takes its corrections with it', async () => {
    indexer.rejectFace(faceIn('a2').id);
    indexer.deleteMediaFile(url('a2'));
    add('a2', [BOB]);
    await scan(['a2']);
    expect(owner('a2')).toBe(owner('b1'));
  });
});

test('a file restored from the Vault trash keeps its corrections', async () => {
  const ann = owner('a1');
  add('pair', [BOB], [EVE]);
  await scan(['pair']);
  vaultStore.createItem({
    storageName: 'pair.jpg',
    originalName: 'pair.jpg',
    size: 1,
    sha256: 'x',
  });
  indexer.reassignFace(faceIn('pair').id, ann);
  indexer.rejectFace(faceIn('pair', 1).id);

  const trashed = vaultStore.prepareDelete(root, url('pair'));
  indexer.deleteMediaFile(url('pair'));
  vaultStore.completeDeletes([trashed]);
  expect(faceIn('pair')).toBeUndefined();

  vaultStore.restore(root, trashed.item.id);
  await scan(['pair']);
  expect(owner('pair')).toBe(ann);
  expect(faceIn('pair', 1)).toBeUndefined();
});

describe('an index from an older version', () => {
  const names = () =>
    people()
      .map(({ name }) => name)
      .sort();

  test('is not replaced by a scan of only some files', async () => {
    indexer.renamePerson(owner('a1'), 'Ann');
    const before = names();
    store.patchFaceIndex({ version: 1 });
    add('stranger', [EVE]);
    expect(await scan(['stranger'])).toMatchObject({ ok: false, retryable: true });
    await scan();
    expect(names()).toEqual(expect.arrayContaining(before));
    expect(names()).toHaveLength(before.length + 1);
  });

  test('is not replaced while some of its files cannot be read', async () => {
    indexer.renamePerson(owner('b1'), 'Bob');
    const before = names();
    store.patchFaceIndex({ version: 1 });
    const detect = sidecar.detectFaces.getMockImplementation();
    sidecar.detectFaces.mockImplementation((file) =>
      /b\d.jpg$/.test(file) ? { ok: false, error: 'offline' } : detect(file),
    );
    const interrupted = await scan();
    sidecar.detectFaces.mockImplementation(detect);
    expect(interrupted).toMatchObject({ ok: false, retryable: true });
    await scan();
    expect(names()).toEqual(before);
  });

  test('is not emptied by deleting a file', async () => {
    indexer.renamePerson(owner('a1'), 'Ann');
    const before = names();
    store.patchFaceIndex({ version: 1 });
    expect(indexer.deleteMediaFile(url('a2'))).toMatchObject({ ok: true });
    await scan();
    expect(names()).toEqual(before);
    expect(faceIn('a2')).toBeUndefined();
  });

  test('is not emptied by a favorite, a dismissed pair or a saved search', async () => {
    indexer.renamePerson(owner('a1'), 'Ann');
    const before = names();
    const pair = [owner('a1'), owner('b1')];
    store.patchFaceIndex({ version: 1 });
    indexer.toggleFavorite(url('a1'));
    indexer.dismissDuplicatePersonSuggestion(...pair);
    indexer.saveCollection('Cats', { q: 'cat' });
    await scan();
    expect(names()).toEqual(before);
    expect(indexer.getFavorites()).toEqual([url('a1')]);
    expect(pairs()).toHaveLength(1);
  });
  const pairs = () => indexer._private.loadIndex([]).ignoredDuplicatePairs;
});
