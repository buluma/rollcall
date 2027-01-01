import { describe, expect, test } from 'bun:test';
import {
  activePills,
  FAVORITES_PILLS,
  GALLERY_PILLS,
  LIBRARY_PILLS,
  PEOPLE_PILLS,
  resetPill,
} from '../web/src/lib/filter-pills.js';

// Active-filter pills shared by People, Library and Favorites (RC-82).
describe('filter-pills', () => {
  test('Library lists each active filter with a readable label', () => {
    const filters = {
      search: '  dinner ',
      smart: false,
      date: 'week',
      tag: '#food',
      type: 'video',
      coverage: 'no-faces',
      minMb: 10,
      maxMb: 50,
      sort: 'date-asc',
    };
    expect(activePills(filters, LIBRARY_PILLS)).toEqual([
      { key: 'search', label: 'Search: dinner' },
      { key: 'date', label: 'Date: Last 7 days' },
      { key: 'tag', label: 'Tag: #food' },
      { key: 'type', label: 'Type: Videos' },
      { key: 'coverage', label: 'Faces: No faces' },
      { key: 'minMb', label: 'Above 10 MB' },
      { key: 'maxMb', label: 'Below 50 MB' },
    ]);
  });

  test('the filters behind the ready-made collections can be seen and removed', () => {
    const filters = { date: 'on-this-day', unwatched: true, minSec: 180, maxSec: null, minMb: 50 };
    const pills = activePills(filters, GALLERY_PILLS);
    expect(pills).toEqual([
      { key: 'date', label: 'Date: On this day' },
      { key: 'minMb', label: 'Above 50 MB' },
      { key: 'unwatched', label: 'Unwatched videos' },
      { key: 'minSec', label: 'Longer than 3:00' },
    ]);
    const left = pills.reduce((rest, { key }) => resetPill(rest, key, GALLERY_PILLS), filters);
    expect(left).toEqual({ date: '', unwatched: false, minSec: null, maxSec: null, minMb: null });
  });

  test('a smart search is labelled as such', () => {
    expect(activePills({ search: 'red dress', smart: true }, LIBRARY_PILLS)).toEqual([
      { key: 'search', label: 'Smart search: red dress' },
    ]);
  });

  test('nothing set means no pills', () => {
    expect(
      activePills({ search: '', date: '', tag: null, type: null, coverage: null }, LIBRARY_PILLS),
    ).toEqual([]);
  });

  test('People shows its default "hide singles" as a pill, so the hidden people are explained', () => {
    expect(
      activePills(
        { search: '', hideSingles: true, favoritesOnly: true, date: 'older', sort: 'count' },
        PEOPLE_PILLS,
      ),
    ).toEqual([
      { key: 'hideSingles', label: 'Hiding people with one match' },
      { key: 'favoritesOnly', label: 'Favorites only' },
      { key: 'date', label: 'Date: Older' },
    ]);
    expect(activePills({ vault: 'only' }, PEOPLE_PILLS)).toEqual([
      { key: 'vault', label: 'Vault only' },
    ]);
    expect(activePills({ vault: 'hide' }, PEOPLE_PILLS)).toEqual([
      { key: 'vault', label: 'Hiding Vault-only people' },
    ]);
  });

  test('Favorites names the person and source', () => {
    expect(
      activePills(
        {
          type: 'image',
          people: ['p1', 'gone'],
          personNames: { p1: '@chef' },
          source: 'tiktok.com',
          minMb: 0,
          maxMb: null,
          date: '',
        },
        FAVORITES_PILLS,
      ),
    ).toEqual([
      { key: 'type', label: 'Type: Photos' },
      { key: 'minMb', label: 'Above 0 MB' },
      { key: 'people:p1', label: '@chef' },
      { key: 'people:gone', label: 'Selected person' },
      { key: 'source', label: 'Source: tiktok.com' },
    ]);
  });

  test('an unknown option value still shows, as itself', () => {
    expect(activePills({ date: 'last-year' }, LIBRARY_PILLS)).toEqual([
      { key: 'date', label: 'Date: last-year' },
    ]);
  });

  test('resetPill gives back the filters with only that one cleared', () => {
    const filters = { search: 'x', tag: '#a', hideSingles: true, date: 'week' };
    expect(resetPill(filters, 'tag', LIBRARY_PILLS)).toEqual({ ...filters, tag: null });
    expect(resetPill(filters, 'search', LIBRARY_PILLS)).toEqual({ ...filters, search: '' });
    expect(resetPill(filters, 'hideSingles', PEOPLE_PILLS)).toEqual({
      ...filters,
      hideSingles: false,
    });
    expect(filters.tag).toBe('#a');
  });

  test('resetPill takes out one person, or all of them', () => {
    const filters = { tag: '#a', people: ['p1', 'p2:x', 'p3'] };
    expect(resetPill(filters, 'people:p2:x', FAVORITES_PILLS).people).toEqual(['p1', 'p3']);
    expect(resetPill(filters, 'people', FAVORITES_PILLS)).toEqual({ tag: '#a', people: [] });
    expect(resetPill(filters, 'unknown:p1', FAVORITES_PILLS)).toBe(filters);
    expect(filters.people).toHaveLength(3);
  });
});
