/* global URL, URLSearchParams */
import { describe, expect, test } from 'bun:test';
import {
  FAVORITES_URL_FILTERS,
  filterParamsPresent,
  GALLERY_URL_FILTERS,
  filtersFromParams,
  filtersToParams,
  LIBRARY_URL_FILTERS,
  PEOPLE_URL_FILTERS,
  SEARCH_URL_FILTERS,
  urlWithFilters,
} from '../web/src/lib/url-filters.js';

const LIBRARY_DEFAULTS = {
  search: '',
  smart: false,
  tag: null,
  type: null,
  coverage: null,
  minMb: null,
  maxMb: null,
  date: '',
  sort: 'date-desc',
};
const PEOPLE_DEFAULTS = {
  search: '',
  hideSingles: true,
  favoritesOnly: false,
  group: '',
  vault: '',
  sort: 'count',
  date: '',
};
const FAVORITES_DEFAULTS = {
  ...LIBRARY_DEFAULTS,
  people: [],
  source: null,
};

// Browse filters mirrored into the URL (RC-84).
describe('url-filters', () => {
  test('Library writes only non-default filters, in a stable readable order', () => {
    const filters = { ...LIBRARY_DEFAULTS, type: 'video', tag: '#food', sort: 'date-asc' };
    expect(filtersToParams(filters, LIBRARY_URL_FILTERS).toString()).toBe(
      'tag=%23food&type=video&sort=date-asc',
    );
    expect(filtersToParams(LIBRARY_DEFAULTS, LIBRARY_URL_FILTERS).toString()).toBe('');
  });

  test('Library round-trips every filter', () => {
    const filters = {
      search: 'dinner at home',
      smart: true,
      tag: '#food',
      type: 'image',
      coverage: 'no-faces',
      minMb: 0.5,
      maxMb: 100,
      date: 'week',
      sort: 'size-desc',
    };
    const params = new URLSearchParams(filtersToParams(filters, LIBRARY_URL_FILTERS).toString());
    expect(filtersFromParams(params, LIBRARY_URL_FILTERS)).toEqual(filters);
  });

  test('the gallery round-trips lengths, unwatched videos and this day in earlier years', () => {
    const query = 'date=on-this-day&unwatched=1&minSec=60&maxSec=600';
    const filters = filtersFromParams(new URLSearchParams(query), GALLERY_URL_FILTERS);
    expect(filters).toMatchObject({
      date: 'on-this-day',
      unwatched: true,
      minSec: 60,
      maxSec: 600,
    });
    expect(filtersToParams(filters, GALLERY_URL_FILTERS).toString()).toBe(query);
    const on = (defs) => filtersFromParams(new URLSearchParams(query), defs).date;
    expect([SEARCH_URL_FILTERS, FAVORITES_URL_FILTERS, PEOPLE_URL_FILTERS].map(on)).toEqual([
      'on-this-day',
      'on-this-day',
      '',
    ]);
  });

  test('missing params read back as defaults', () => {
    expect(filtersFromParams(new URLSearchParams(''), LIBRARY_URL_FILTERS)).toEqual(
      LIBRARY_DEFAULTS,
    );
    expect(filtersFromParams(new URLSearchParams(''), PEOPLE_URL_FILTERS)).toEqual(PEOPLE_DEFAULTS);
    expect(filtersFromParams(new URLSearchParams(''), FAVORITES_URL_FILTERS)).toEqual(
      FAVORITES_DEFAULTS,
    );
  });

  test('invalid values are dropped back to their default', () => {
    const params = new URLSearchParams(
      'type=gif&coverage=maybe&minMb=-1&maxMb=big&date=yesterday&sort=random&smart=yes&tag=&search=',
    );
    expect(filtersFromParams(params, LIBRARY_URL_FILTERS)).toEqual(LIBRARY_DEFAULTS);
    expect(
      filtersFromParams(new URLSearchParams('singles=hide&favorites=0&sort=x'), PEOPLE_URL_FILTERS),
    ).toEqual(PEOPLE_DEFAULTS);
  });

  test('blank text filters are not written', () => {
    const filters = { ...LIBRARY_DEFAULTS, search: '   ', tag: '' };
    expect(filtersToParams(filters, LIBRARY_URL_FILTERS).toString()).toBe('');
  });

  test('People maps its booleans and the default sort to readable values', () => {
    const filters = {
      search: 'amy',
      hideSingles: false,
      favoritesOnly: true,
      group: 'review',
      vault: 'hide',
      sort: '',
      date: 'today',
    };
    const params = filtersToParams(filters, PEOPLE_URL_FILTERS);
    expect(params.toString()).toBe(
      'search=amy&singles=show&favorites=1&group=review&vault=hide&sort=default&date=today',
    );
    expect(filtersFromParams(params, PEOPLE_URL_FILTERS)).toEqual(filters);
    expect(
      filtersToParams({ ...PEOPLE_DEFAULTS, sort: 'latest' }, PEOPLE_URL_FILTERS).toString(),
    ).toBe('sort=latest');
    for (const vault of ['only', 'hide'])
      expect(filtersToParams({ ...PEOPLE_DEFAULTS, vault }, PEOPLE_URL_FILTERS).toString()).toBe(
        `vault=${vault}`,
      );
    expect(filtersFromParams(new URLSearchParams('vault=x'), PEOPLE_URL_FILTERS).vault).toBe('');
    expect(filtersFromParams(new URLSearchParams('sort=added'), PEOPLE_URL_FILTERS).sort).toBe(
      'added',
    );
  });

  test('Favorites round-trips person and source names', () => {
    const filters = {
      ...LIBRARY_DEFAULTS,
      sort: 'size-asc',
      people: ['@amy & co'],
      source: 'TikTok',
      minMb: 10,
      maxMb: null,
      date: 'older',
      type: 'video',
    };
    const params = new URLSearchParams(filtersToParams(filters, FAVORITES_URL_FILTERS).toString());
    expect(params.toString()).toBe(
      'type=video&person=%40amy+%26+co&source=TikTok&minMb=10&date=older&sort=size-asc',
    );
    expect(filtersFromParams(params, FAVORITES_URL_FILTERS)).toEqual(filters);
  });

  test('several people each get a param, in the order they were picked', () => {
    const filters = {
      ...LIBRARY_DEFAULTS,
      unwatched: false,
      minSec: null,
      maxSec: null,
      favoritesOnly: false,
      people: ['p2', 'a,b', 'p1'],
      sort: 'name',
    };
    const params = filtersToParams(filters, GALLERY_URL_FILTERS);
    expect(params.toString()).toBe('sort=name&person=p2&person=a%2Cb&person=p1');
    expect(filtersFromParams(params, GALLERY_URL_FILTERS)).toEqual(filters);

    // A link with one person still works; blanks and repeats are dropped.
    const read = (query) => filtersFromParams(new URLSearchParams(query), GALLERY_URL_FILTERS);
    expect(read('person=p1').people).toEqual(['p1']);
    expect(read('person=p1&person=&person=p1&person=p2').people).toEqual(['p1', 'p2']);

    const url = new URL('http://x/library?collection=c&person=p1&person=p2&type=video');
    expect(
      urlWithFilters(url, { ...filters, people: ['p2'], sort: 'date-desc' }, GALLERY_URL_FILTERS),
    ).toBe('/library?collection=c&person=p2');
  });

  test('the order by arrival can be linked to', () => {
    for (const defs of [GALLERY_URL_FILTERS, SEARCH_URL_FILTERS, FAVORITES_URL_FILTERS])
      expect(filtersFromParams(new URLSearchParams('sort=added'), defs).sort).toBe('added');
  });

  test('filterParamsPresent only counts this page’s own params', () => {
    expect(filterParamsPresent(new URLSearchParams('collection=a'), LIBRARY_URL_FILTERS)).toBe(
      false,
    );
    expect(filterParamsPresent(new URLSearchParams('type=video'), LIBRARY_URL_FILTERS)).toBe(true);
    expect(filterParamsPresent(new URLSearchParams('singles=show'), PEOPLE_URL_FILTERS)).toBe(true);
  });

  test('urlWithFilters replaces filter params and keeps the rest', () => {
    const url = new URL('http://x/library?collection=c1&type=image&search=old&focus=search#top');
    const filters = { ...LIBRARY_DEFAULTS, type: 'video' };
    expect(urlWithFilters(url, filters, LIBRARY_URL_FILTERS)).toBe(
      '/library?collection=c1&focus=search&type=video#top',
    );
    expect(
      urlWithFilters(new URL('http://x/library?type=image'), LIBRARY_DEFAULTS, LIBRARY_URL_FILTERS),
    ).toBe('/library');
  });

  test('urlWithFilters can drop one-shot params too', () => {
    const url = new URL('http://x/library?reveal=%2Fmedia-files%2Fa.jpg&collection=c1');
    const filters = { ...LIBRARY_DEFAULTS, search: 'a.jpg' };
    expect(urlWithFilters(url, filters, LIBRARY_URL_FILTERS, ['reveal', 'collection'])).toBe(
      '/library?search=a.jpg',
    );
  });
});
