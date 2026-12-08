import { beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMomentAlbumStore, validateRange } = require('../lib/momentAlbumStore');

// Moment Albums (RC-76): ordered, time-ranged clips from videos.
describe('momentAlbumStore', () => {
  let db;
  let store;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    store = createMomentAlbumStore(db);
  });

  const clip = (n, extra = {}) => ({
    mediaUrl: `/media-files/${n}.mp4`,
    start: 1,
    end: 4,
    ...extra,
  });

  test('creates, lists, renames and deletes albums', () => {
    const album = store.createAlbum('Punchlines');
    expect(album).toMatchObject({ name: 'Punchlines', entries: [] });
    expect(typeof album.id).toBe('string');
    store.createAlbum('Recipes');

    expect(store.listAlbums().map((a) => a.name)).toEqual(['Punchlines', 'Recipes']);
    expect(store.renameAlbum(album.id, 'Best bits').name).toBe('Best bits');
    expect(store.renameAlbum('missing', 'x')).toBe(null);

    expect(store.deleteAlbum(album.id)).toBe(true);
    expect(store.deleteAlbum(album.id)).toBe(false);
    expect(store.listAlbums().map((a) => a.name)).toEqual(['Recipes']);
  });

  test('entries keep their order, ranges and titles, and survive a new store instance', () => {
    const album = store.createAlbum('Steps');
    const a = store.addEntry(album.id, clip('a', { title: 'Chop' }));
    const b = store.addEntry(album.id, clip('b', { start: 10.5, end: 12 }));
    // The same video can appear more than once.
    const c = store.addEntry(album.id, clip('a', { start: 20, end: 25 }));

    const reloaded = createMomentAlbumStore(db).getAlbum(album.id);
    expect(reloaded.entries.map((e) => e.id)).toEqual([a.id, b.id, c.id]);
    expect(reloaded.entries[0]).toMatchObject({
      mediaUrl: '/media-files/a.mp4',
      start: 1,
      end: 4,
      title: 'Chop',
    });
    expect(reloaded.entries[1].title).toBe(null);
  });

  test('updates and removes one entry', () => {
    const album = store.createAlbum('Steps');
    const a = store.addEntry(album.id, clip('a'));
    const b = store.addEntry(album.id, clip('b'));

    expect(store.updateEntry(album.id, a.id, { end: 9, title: 'Longer' })).toMatchObject({
      start: 1,
      end: 9,
      title: 'Longer',
    });
    expect(store.updateEntry(album.id, a.id, { title: null }).title).toBe(null);
    expect(store.updateEntry(album.id, 'missing', { end: 9 })).toBe(null);
    expect(() => store.updateEntry(album.id, a.id, { start: 10 })).toThrow(
      'end must be after start',
    );

    expect(store.removeEntry(album.id, a.id)).toBe(true);
    expect(store.removeEntry(album.id, a.id)).toBe(false);
    expect(store.getAlbum(album.id).entries.map((e) => e.id)).toEqual([b.id]);
  });

  test("reorders with an exact permutation of the album's entries only", () => {
    const album = store.createAlbum('Steps');
    const [a, b, c] = ['a', 'b', 'c'].map((n) => store.addEntry(album.id, clip(n)).id);

    expect(store.reorderEntries(album.id, [c, a, b])).toBe(true);
    expect(store.getAlbum(album.id).entries.map((e) => e.id)).toEqual([c, a, b]);
    // A later addition goes to the end of the new order.
    const d = store.addEntry(album.id, clip('d')).id;
    expect(store.getAlbum(album.id).entries.map((e) => e.id)).toEqual([c, a, b, d]);

    expect(() => store.reorderEntries(album.id, [a, b])).toThrow('must list every entry once');
    expect(() => store.reorderEntries(album.id, [a, a, b, c])).toThrow(
      'must list every entry once',
    );
    expect(store.reorderEntries('missing', [])).toBe(false);
  });

  test('an entry cannot be added to an album that does not exist', () => {
    expect(store.addEntry('missing', clip('a'))).toBe(null);
  });

  test('deleting an album removes its entries', () => {
    const album = store.createAlbum('Steps');
    store.addEntry(album.id, clip('a'));
    store.deleteAlbum(album.id);
    expect(db.query('SELECT COUNT(*) AS n FROM moment_entries').get().n).toBe(0);
  });

  test('entriesForMedia lists where a video is used', () => {
    const one = store.createAlbum('One');
    const two = store.createAlbum('Two');
    store.addEntry(one.id, clip('a'));
    store.addEntry(two.id, clip('a', { start: 5, end: 6 }));
    store.addEntry(two.id, clip('b'));
    expect(
      store
        .entriesForMedia('/media-files/a.mp4')
        .map((e) => e.albumId)
        .sort(),
    ).toEqual([one.id, two.id].sort());
  });

  test('validateRange accepts a forward range of real seconds and names what is wrong', () => {
    expect(validateRange(0, 2.5)).toBe(null);
    expect(validateRange(-1, 2)).toBe('start must be a number of seconds, 0 or more');
    expect(validateRange('1', 2)).toBe('start must be a number of seconds, 0 or more');
    expect(validateRange(1, Number.POSITIVE_INFINITY)).toBe('end must be a number of seconds');
    expect(validateRange(3, 3)).toBe('end must be after start');
  });
});
