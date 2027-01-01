import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

// Suggesting which faces of one person are someone else, and moving them on
// the user's word (RC-152).

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-split-'));
const root = path.join(data, 'media');
const crops = path.join(data, '.rollcall');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = root;
fs.mkdirSync(root);
fs.mkdirSync(crops);
const store = require('../lib/sqliteStore');
const sidecar = require('../lib/faceSidecarClient');
const indexer = require('../lib/faceIndexer');
const sharp = require('sharp');
const { faceVector } = require('../tests/helpers/faceVector');

const image = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#888' } })
  .jpeg()
  .toBuffer();

const url = (file) => `/media-files/${file}.jpg`;
let detected;
spyOn(sidecar, 'health').mockImplementation(async () => ({ ok: true }));
spyOn(sidecar, 'detectFaces').mockImplementation(async () => ({ ok: true, faces: detected }));
// Nothing without an account looks alike here, unless a test says otherwise.
const alone = async (faces) => ({ ok: true, clusters: [], noise: faces.map((_, i) => i) });
const cluster = spyOn(sidecar, 'clusterFaces');

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});
beforeEach(() => {
  store.remove('face-index');
  store.remove('vault');
  for (const dir of [root, crops])
    for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir, file));
  cluster.mockImplementation(alone);
});

/** `count` faces of whoever `who` is, called prefix0, prefix1... each in its own file. */
const facesOf = (prefix, who, count, extra = {}) =>
  Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    embedding: who.length ? who : faceVector(who + i / 1000),
    ...extra,
  }));

function write(people) {
  const faces = Object.entries(people).flatMap(([personId, { faces: list }]) =>
    list.map((face) => ({
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      score: 0.9,
      qualityScore: 0.9,
      personId,
      mediaUrl: url(face.id),
      cropUrl: `/api/media/face/${face.id}.jpg`,
      sourceHandle: people[personId].handle || null,
      ...face,
    })),
  );
  for (const face of faces) {
    fs.writeFileSync(path.join(root, path.basename(face.mediaUrl)), face.id);
    fs.writeFileSync(path.join(crops, `${face.id}.jpg`), face.id);
  }
  store.set('face-index', {
    version: 2,
    model: 'buffalo_l',
    dim: 512,
    indexed: [],
    indexedUrls: [...new Set(faces.map((face) => face.mediaUrl))],
    faces,
    persons: Object.entries(people).map(([id, { faces: list, handle, ...rest }]) => ({
      id,
      name: handle || id,
      nameSource: handle ? 'default' : 'custom',
      identityHandle: handle || null,
      centroid: list[0]?.embedding || null,
      faceCount: list.length,
      faceUrl: `/api/media/face/${id}.jpg`,
      mediaUrls: [
        ...new Set(faces.filter((face) => face.personId === id).map((face) => face.mediaUrl)),
      ],
      ...rest,
    })),
  });
}
async function scan(file, faces, sourceHandle = null) {
  fs.writeFileSync(path.join(root, `${file}.jpg`), image);
  // Files with the same bytes would count as already scanned.
  fs.appendFileSync(path.join(root, `${file}.jpg`), file);
  detected = faces.map((embedding) => ({ x: 0, y: 0, w: 100, h: 100, score: 0.9, embedding }));
  const result = await indexer.buildIndex([{ url: url(file), type: 'image', sourceHandle }]);
  expect(result.ok).toBe(true);
}
const suggest = (id, options) => indexer.getSplitSuggestions(id, options);
const lookIds = (id, options) =>
  suggest(id, options).looks.map(({ faces }) => faces.map((f) => f.id));
const person = (id) => indexer.getPersonWithFaces(id);
const faceIds = (id) =>
  person(id)
    ?.faces.map((face) => face.id)
    .sort();
const listed = (id) => indexer.getPersons().find((item) => item.id === id);
const cover = (id) => fs.readFileSync(path.join(crops, `${id}.jpg`), 'utf8');
const mixedIds = async () =>
  (await indexer.getMixedGroups(indexer.getPersons())).map(({ personId }) => personId);

/** A face turned by `angle` from the first one, so 1.05 is just over 1 apart. */
function turned(angle) {
  const face = new Array(512).fill(0);
  face[0] = Math.cos(angle);
  face[1] = Math.sin(angle);
  return face;
}

describe('suggestions', () => {
  test('there are none for one look, single strangers or someone unknown', () => {
    write({
      same: { faces: facesOf('s', 50, 6) },
      almost: { faces: [...facesOf('a', 50, 6), ...facesOf('b', 60, 1), ...facesOf('c', 70, 1)] },
      none: { faces: [] },
    });
    expect(suggest('same').looks).toEqual([]);
    expect(suggest('almost').looks).toEqual([]);
    expect(suggest('none').looks).toEqual([]);
    expect(suggest('nobody')).toBeNull();
  });

  test('each other look comes with its faces, distances and what was set by hand', () => {
    write({
      mix: {
        faces: [
          ...facesOf('two', 70, 2),
          ...facesOf('three', 60, 3, { pinnedPersonId: 'mix', mediaUrl: url('video') }),
          ...facesOf('main', 50, 5),
        ],
      },
    });
    const { main, looks, kept } = suggest('mix');
    expect(main).toMatchObject({ count: 5 });
    expect(main.examples).toHaveLength(3);
    expect(kept).toEqual([]);
    expect(looks.map(({ faces }) => faces.length)).toEqual([3, 2]);
    expect(looks[0]).toMatchObject({ files: 1, manual: 3, maybeSame: false });
    expect(looks[1]).toMatchObject({ files: 2, manual: 0, maybeSame: false });
    expect(looks[1].faces[0]).toEqual({
      id: 'two0',
      cropUrl: '/api/media/face/two0.jpg',
      mediaUrl: indexer._private.loadIndex().faces.find(({ id }) => id === 'two0').mediaUrl,
    });
    expect(looks[0].faces.map(({ mediaUrl }) => mediaUrl)).toEqual(Array(3).fill(url('video')));
    expect(looks[0].distance).toBeCloseTo(Math.SQRT2, 1);
    expect(looks[0].spread).toBeLessThan(0.01);
  });

  test('a look close to the largest one may be the same person, and comes last', () => {
    write({
      mix: {
        faces: [
          ...facesOf('main', turned(0), 5),
          ...facesOf('angle', turned(1.06), 4),
          ...facesOf('other', 60, 2),
        ],
      },
    });
    expect(suggest('mix').looks.map(({ faces, maybeSame }) => [faces.length, maybeSame])).toEqual([
      [2, false],
      [4, true],
    ]);
  });

  test('faces from hidden files are left out', () => {
    write({ mix: { faces: [...facesOf('main', 50, 5), ...facesOf('secret', 60, 3)] } });
    const hiddenFile = (file) => file.includes('secret');
    expect(lookIds('mix')).toEqual([['secret0', 'secret1', 'secret2']]);
    expect(suggest('mix', { hiddenFile }).looks).toEqual([]);
  });
});

describe('moving the faces', () => {
  const mix = () => ({ mix: { faces: [...facesOf('main', 50, 4), ...facesOf('ann', 60, 3)] } });
  const annIds = ['ann0', 'ann1', 'ann2'];

  test('to a new person keeps both apart, also after a scan', async () => {
    write(mix());
    const result = indexer.splitPerson('mix', annIds, { name: 'Ann' });
    expect(result).toMatchObject({ ok: true, moved: 3, person: { name: 'Ann' } });
    const { id } = result.person;
    const holds = () => {
      expect(faceIds(id)).toEqual(annIds);
      expect(listed(id)).toMatchObject({ name: 'Ann', isUnidentified: false, count: 3 });
      expect(listed(id).mediaUrls.sort()).toEqual(annIds.map(url));
      expect(faceIds('mix')).toEqual(['main0', 'main1', 'main2', 'main3']);
      expect(listed('mix').mediaUrls.some((file) => file.includes('ann'))).toBe(false);
      expect(person(id).faces.every((face) => face.pinned)).toBe(true);
      expect(store.readFaceIndex([]).ignoredDuplicatePairs).toEqual([[id, 'mix'].sort().join(':')]);
    };
    holds();
    expect(cover(id)).toStartWith('ann');
    expect(suggest('mix').looks).toEqual([]);
    // The grouping would rather have them all together.
    cluster.mockImplementation(async (faces) => ({
      ok: true,
      noise: [],
      clusters: [
        { memberIdxs: faces.map((_, i) => i), faceCount: faces.length, centroid: faceVector(50) },
      ],
    }));
    await scan('new', [faceVector(50.01)]);
    expect(faceIds(id)).toEqual(annIds);
    expect(faceIds('mix')).toHaveLength(5);
    expect(listed(id).name).toBe('Ann');
  });

  test('without a name makes an unknown person with a free number', () => {
    write({ ...mix(), other: { faces: [], name: 'Person 7', nameSource: 'default' } });
    const { person: made } = indexer.splitPerson('mix', annIds);
    expect(made.name).toBe('Person 8');
    expect(listed(made.id).isUnidentified).toBe(true);
  });

  test('to an existing person adds them there', () => {
    write({ ...mix(), ann: { faces: facesOf('old', 60.1, 2) } });
    const result = indexer.splitPerson('mix', annIds, { targetId: 'ann' });
    expect(result).toMatchObject({ ok: true, moved: 3, person: { id: 'ann', name: 'ann' } });
    expect(faceIds('ann')).toEqual([...annIds, 'old0', 'old1']);
    expect(listed('ann')).toMatchObject({ count: 5 });
    expect(indexer.getPersons()).toHaveLength(2);
  });

  test('out of an account leaves its posts and its handle with the account', async () => {
    write({
      acc: {
        handle: '@acc',
        faces: [
          ...facesOf('own', 50, 4),
          ...facesOf('friend', 60, 2),
          // Merged in from elsewhere, so this post is not the account's.
          { ...facesOf('guest', 60.01, 1)[0], sourceHandle: '@other', pinnedPersonId: 'acc' },
        ],
      },
    });
    const { person: made } = indexer.splitPerson('acc', ['friend0', 'friend1', 'guest0'], {
      name: 'Friend',
    });
    const holds = () => {
      expect(faceIds('acc').filter((id) => id.startsWith('own'))).toHaveLength(4);
      expect(faceIds(made.id)).toEqual(['friend0', 'friend1', 'guest0']);
      const files = listed('acc').mediaUrls;
      expect(files).toContain(url('friend0'));
      expect(files).toContain(url('friend1'));
      expect(files).not.toContain(url('guest0'));
      expect(person('acc').identityHandle).toBe('@acc');
      expect(person(made.id).identityHandle).toBeNull();
    };
    holds();
    await scan('post', [faceVector(60.02)], '@acc');
    holds();
    // Every new face in the account's posts is still theirs.
    expect(faceIds('acc')).toHaveLength(5);
  });

  test('replaces an earlier choice only for the faces that were named', () => {
    write({
      mix: {
        faces: [...facesOf('main', 50, 3), ...facesOf('ann', 60, 3, { pinnedPersonId: 'mix' })],
      },
    });
    const { person: made } = indexer.splitPerson('mix', ['ann0', 'ann2'], { name: 'Ann' });
    expect(faceIds(made.id)).toEqual(['ann0', 'ann2']);
    expect(person('mix').faces.find(({ id }) => id === 'ann1').pinned).toBe(true);
  });

  test('covers show the largest look that is left, or the one chosen before', () => {
    const faces = [
      ...facesOf('blur', 50, 4, { qualityScore: 0.5 }),
      ...facesOf('ann', 60, 3),
      ...facesOf('crisp', 70, 2),
    ];
    write({ mix: { faces } });
    indexer.splitPerson('mix', annIds, { name: 'Ann' });
    expect(cover('mix')).toStartWith('blur');

    write({ mix: { faces, pinnedCoverFaceId: 'crisp0' } });
    indexer.splitPerson('mix', annIds, { name: 'Ann' });
    expect(cover('mix')).toBe('crisp0');

    write({ mix: { faces, pinnedCoverFaceId: 'ann1' } });
    indexer.splitPerson('mix', annIds, { name: 'Ann' });
    expect(cover('mix')).toStartWith('blur');
    expect(person('mix').faces.some((face) => face.isCover)).toBe(false);
  });

  test('changes nothing when the request does not fit', () => {
    write({ ...mix(), bob: { faces: facesOf('bob', 80, 2) } });
    const before = JSON.stringify(store.readFaceIndex(['faces', 'persons']));
    const all = [...annIds, 'main0', 'main1', 'main2', 'main3'];
    const hiddenFile = (file) => file.includes('ann1');
    for (const [status, ...args] of [
      [404, 'nobody', annIds],
      [404, 'mix', annIds, { targetId: 'nobody' }],
      [400, 'mix', annIds, { targetId: 'mix' }],
      [400, 'mix', all, { name: 'All' }],
      [409, 'mix', ['ann0', 'gone'], { name: 'Ann' }],
      [409, 'mix', ['ann0', 'bob0'], { name: 'Ann' }],
      [409, 'mix', annIds, { name: 'Ann', hiddenFile }],
    ]) {
      expect(indexer.splitPerson(...args)).toEqual({
        ok: false,
        status,
        error: expect.any(String),
      });
    }
    expect(JSON.stringify(store.readFaceIndex(['faces', 'persons']))).toBe(before);
  });
});

describe('"they belong here"', () => {
  const people = () => ({ mix: { faces: [...facesOf('main', 50, 5), ...facesOf('ann', 60, 4)] } });
  const annIds = ['ann0', 'ann1', 'ann2', 'ann3'];

  test('drops the suggestion and the mixed group, until it is taken back', async () => {
    write(people());
    expect(await mixedIds()).toEqual(['mix']);
    expect(indexer.keepFaces('mix', annIds)).toBe(true);
    expect(suggest('mix')).toMatchObject({ looks: [], kept: annIds, main: { count: 9 } });
    expect(await mixedIds()).toEqual([]);
    // Nothing else changed: they are not pinned.
    expect(person('mix').faces.some((face) => face.pinned)).toBe(false);

    expect(indexer.keepFaces('mix', annIds, false)).toBe(true);
    expect(lookIds('mix')).toEqual([annIds]);
    expect(await mixedIds()).toEqual(['mix']);
  });

  test('covers a new face with the same look, but not a new look', async () => {
    write({ acc: { handle: '@acc', faces: people().mix.faces } });
    indexer.keepFaces('acc', annIds);
    await scan('more', [faceVector(60.02)], '@acc');
    expect(suggest('acc').looks).toEqual([]);
    await scan('eve1', [faceVector(80)], '@acc');
    await scan('eve2', [faceVector(80.1)], '@acc');
    expect(suggest('acc').looks.map(({ faces }) => faces.length)).toEqual([2]);
  });

  test('does not follow a face to someone else, but does follow a merge', () => {
    write({ ...people(), bob: { faces: facesOf('bob', 80, 5) } });
    indexer.keepFaces('mix', annIds);
    indexer.splitPerson('mix', annIds, { targetId: 'bob' });
    expect(lookIds('bob')).toEqual([annIds]);

    write({ ...people(), bob: { faces: facesOf('bob', 80, 6) } });
    indexer.keepFaces('mix', annIds);
    indexer.mergePerson('mix', 'bob');
    expect(lookIds('bob')).toEqual([['main0', 'main1', 'main2', 'main3', 'main4']]);
  });

  test('is refused for faces of someone else', () => {
    write({ ...people(), bob: { faces: facesOf('bob', 80, 2) } });
    expect(indexer.keepFaces('mix', ['ann0', 'bob0'])).toBe(false);
    expect(indexer.keepFaces('mix', [])).toBe(false);
    expect(suggest('mix').kept).toEqual([]);
  });
});

// The share shown on the People and person pages (RC-170).
describe('how many faces look alike', () => {
  const share = (id) => listed(id).confidence;

  test('counts the largest look, however much the others differ', async () => {
    write({
      acc: { handle: '@acc', faces: [...facesOf('own', 50, 5), ...facesOf('friend', 60, 2)] },
      one: { faces: facesOf('one', 90, 1) },
    });
    await scan('post', [faceVector(50.02)], '@acc');
    expect(share('acc')).toBeCloseTo(6 / 8);
    // One face says nothing about looking alike, and the pages show a dash.
    expect(share('one')).toBe(0);
  });

  test('is missing rather than wrong until faces are compared, then kept while they stay the same', async () => {
    const stored = (id) => store.readFaceIndexEntity('persons', id).lookShare;
    write({
      old: { handle: '@old', faces: facesOf('old', 50, 3), confidence: 0.32 },
      seen: { handle: '@seen', faces: facesOf('seen', 60, 3), lookShare: 0.123 },
      grew: { handle: '@grew', faces: facesOf('grew', 70, 3), lookShare: 0.123 },
    });
    for (const id of ['old', 'seen', 'grew']) fs.writeFileSync(path.join(crops, `${id}.jpg`), id);
    expect(share('old')).toBeNull();
    await scan('post', [faceVector(70.1)], '@grew');
    expect(['old', 'seen', 'grew'].map(stored)).toEqual([1, 0.123, 1]);
    expect(share('old')).toBe(1);
  });

  test('a few faces without an account do not decide it for a merged person', () => {
    write({
      acc: { handle: '@acc', faces: facesOf('own', 50, 8) },
      found: { faces: facesOf('found', 60, 2) },
    });
    indexer.mergePerson('found', 'acc');
    expect(share('acc')).toBeCloseTo(8 / 10);
  });

  test('follows every change to the faces', () => {
    write({
      mix: { faces: [...facesOf('main', 50, 4), ...facesOf('ann', 60, 3)] },
      bob: { faces: facesOf('bob', 80, 1) },
    });
    indexer.rejectFace('ann2');
    expect(share('mix')).toBeCloseTo(4 / 6);
    indexer.reassignFace('main3', 'bob');
    expect(share('mix')).toBeCloseTo(3 / 5);
    expect(share('bob')).toBeCloseTo(1 / 2);
    indexer.keepFaces('mix', ['ann0', 'ann1']);
    expect(share('mix')).toBe(1);
    indexer.keepFaces('mix', ['ann0', 'ann1'], false);
    expect(share('mix')).toBeCloseTo(3 / 5);
    indexer.splitPerson('mix', ['ann0', 'ann1']);
    expect(share('mix')).toBe(1);
  });

  test('uses only the clearest faces of someone with very many', () => {
    write({
      crowd: {
        faces: [...facesOf('c', 50, 151), ...facesOf('blurry', 60, 40, { qualityScore: 0.2 })],
      },
    });
    indexer.rejectFace('c0');
    expect(share('crowd')).toBe(1);
  });
});
