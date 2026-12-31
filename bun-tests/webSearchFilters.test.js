/* global URLSearchParams */
import { describe, expect, test } from 'bun:test';
import { activePills, resetPill, SEARCH_PILLS } from '../web/src/lib/filter-pills.js';
import {
  activePreset,
  LENGTH_PRESETS,
  outdoorsNote,
  parseLength,
  rangeParams,
  SIZE_PRESETS,
} from '../web/src/lib/search-filters.js';
import {
  filtersFromParams,
  filtersToParams,
  SEARCH_URL_FILTERS,
} from '../web/src/lib/url-filters.js';

const EMPTY = {
  search: '',
  smart: false,
  vault: '',
  tag: null,
  label: null,
  place: null,
  type: null,
  coverage: null,
  minMb: null,
  maxMb: null,
  minSec: null,
  maxSec: null,
  date: '',
  from: '',
  to: '',
  sort: 'date-desc',
};

describe('search ranges (RC-122)', () => {
  test('sizes are sent in bytes, dates as whole local days', () => {
    expect(rangeParams(EMPTY)).toEqual({});
    expect(rangeParams({ ...EMPTY, minMb: 10, maxMb: 0.5 })).toEqual({
      minSize: 10485760,
      maxSize: 524288,
    });
    expect(rangeParams({ ...EMPTY, minSec: 90, maxSec: 600 })).toEqual({
      minDuration: 90,
      maxDuration: 600,
    });
    // The last day counts in full, so the range ends when the next day starts.
    expect(rangeParams({ ...EMPTY, from: '2026-12-01', to: '2026-12-31' })).toEqual({
      from: new Date(2026, 11, 1).getTime() / 1000,
      to: new Date(2027, 0, 1).getTime() / 1000,
    });
  });

  test('a preset is active only for exactly its range', () => {
    const above10 = SIZE_PRESETS.find((preset) => preset.label === 'Above 10 MB');
    expect(above10).toMatchObject({ minMb: 10, maxMb: null });
    expect(activePreset(SIZE_PRESETS, { ...EMPTY, minMb: 10 })).toBe(above10);
    expect(activePreset(SIZE_PRESETS, { ...EMPTY, minMb: 10, maxMb: 20 })).toBeUndefined();
    expect(activePreset(SIZE_PRESETS, EMPTY).label).toBe('Any size');
    expect(activePreset(LENGTH_PRESETS, { ...EMPTY, maxSec: 60 }).label).toBe('Under 1 min');
    expect(activePreset(LENGTH_PRESETS, EMPTY).label).toBe('Any length');
  });

  test('lengths are typed as a clock time or as minutes', () => {
    const cases = { '1:30': 90, ' 0:05 ': 5, '1:02:03': 3723, 2: 120, 1.5: 90, 0: 0 };
    for (const [text, seconds] of Object.entries(cases)) expect(parseLength(text)).toBe(seconds);
    for (const text of ['', '1:75', '1:5', ':30', '-1', '2m', '1:2:3'])
      expect(parseLength(text)).toBe(null);
  });

  test('every filter survives a trip through the URL', () => {
    const filters = {
      ...EMPTY,
      search: 'beach',
      vault: 'vaulted',
      label: '@garden_club',
      place: 'outdoors',
      type: 'video',
      minMb: 1.5,
      maxMb: 100,
      minSec: 90,
      maxSec: 600,
      from: '2026-12-01',
      to: '2026-12-31',
      sort: 'size-desc',
    };
    const params = filtersToParams(filters, SEARCH_URL_FILTERS);
    expect(params.toString()).toBe(
      'search=beach&in=vault&label=%40garden_club&place=outdoors&type=video&minMb=1.5&maxMb=100&minSec=90&maxSec=600&from=2026-12-01&to=2026-12-31&sort=size-desc',
    );
    expect(filtersFromParams(params, SEARCH_URL_FILTERS)).toEqual(filters);
    expect(filtersToParams(EMPTY, SEARCH_URL_FILTERS).toString()).toBe('');
  });

  test('a hand-edited URL cannot set a nonsense range', () => {
    for (const query of [
      'minMb=big',
      'minMb=-1',
      'maxMb=',
      'from=yesterday',
      'to=2026-02-31',
      'in=x',
      'place=indoors',
    ])
      expect(filtersFromParams(new URLSearchParams(query), SEARCH_URL_FILTERS)).toEqual(EMPTY);
  });

  test('a label seen on screen has its own pill', () => {
    const filters = { ...EMPTY, label: 'lakehouse.com' };
    expect(activePills(filters, SEARCH_PILLS)).toEqual([
      { key: 'label', label: 'On screen: lakehouse.com' },
    ]);
    expect(resetPill(filters, 'label', SEARCH_PILLS)).toEqual(EMPTY);
  });

  test('the outdoors filter is worded as a likelihood (RC-181)', () => {
    const filters = { ...EMPTY, place: 'outdoors' };
    expect(activePills(filters, SEARCH_PILLS)).toEqual([
      { key: 'place', label: 'Likely outdoors' },
    ]);
    expect(resetPill(filters, 'place', SEARCH_PILLS)).toEqual(EMPTY);
  });

  test('says what the outdoors filter leaves out', () => {
    expect(outdoorsNote(null)).toBe('');
    expect(outdoorsNote({ total: 4, embedded: 4 })).toBe(
      'Likely outdoors is a suggestion: it is rarely wrong, but misses many outdoor files. A video is judged by its thumbnail.',
    );
    expect(outdoorsNote({ total: 1200, embedded: 1000 })).toEndWith(
      ' 200 files are left out because Rollcall has not analysed their pictures.',
    );
    expect(outdoorsNote({ total: 5, embedded: 4 })).toEndWith(
      ' 1 file is left out because Rollcall has not analysed its picture.',
    );
  });

  test('each bound has its own removable pill', () => {
    const filters = { ...EMPTY, vault: 'vaulted', minMb: 10, maxMb: 50, minSec: 90, maxSec: 600 };
    expect(activePills(filters, SEARCH_PILLS).map((pill) => pill.label)).toEqual([
      'In: Vault',
      'Above 10 MB',
      'Below 50 MB',
      'Longer than 1:30',
      'Shorter than 10:00',
    ]);
    expect(resetPill(filters, 'minMb', SEARCH_PILLS)).toEqual({ ...filters, minMb: null });
    expect(activePills(EMPTY, SEARCH_PILLS)).toEqual([]);
  });
});
