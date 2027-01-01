// Collections that fill themselves (RC-199). Each one is a set of Library
// filters, so it opens as a plain Library link and is counted by the same
// request that the Library makes. Kept free of Svelte imports so the root test
// suite can load it.
import { fetchMediaList, requestJson } from './rollcall-api.js';
import { rangeParams } from './search-filters.js';
import { filtersToParams, GALLERY_URL_FILTERS } from './url-filters.js';

/**
 * @typedef {object} ReadyMadeFilters
 * @property {boolean} [unwatched]
 * @property {string} [date]
 * @property {number} [minMb]
 * @property {number} [minSec]
 * @property {string} [sort]
 */
/** @typedef {{id: string, name: string, about: string, filters: ReadyMadeFilters}} ReadyMade */
/** @typedef {{id: string, name?: string, faceUrl: string | null, count: number}} FrequentPerson */

/** @type {ReadyMade[]} The limits are ones that the Library has a button for. */
export const READY_MADE = [
  {
    id: 'unwatched',
    name: 'Unwatched videos',
    about: 'Not yet played to near the end',
    filters: { unwatched: true },
  },
  {
    id: 'on-this-day',
    name: 'On this day',
    about: 'Posted on this day in earlier years',
    filters: { date: 'on-this-day' },
  },
  {
    id: 'largest',
    name: 'Largest files',
    about: 'Above 10 MB, largest first',
    filters: { minMb: 10, sort: 'size-desc' },
  },
  {
    id: 'long',
    name: 'Long videos',
    about: '3 minutes or longer',
    filters: { minSec: 180 },
  },
];

const NO_RANGES = { minMb: null, maxMb: null, minSec: null, maxSec: null, from: '', to: '' };

/** @param {ReadyMadeFilters} filters */
export const libraryHref = (filters) => `/library?${filtersToParams(filters, GALLERY_URL_FILTERS)}`;

/** @param {string} id */
export const personHref = (id) =>
  `/library?${filtersToParams({ people: [id] }, GALLERY_URL_FILTERS)}`;

/**
 * Asks for the newest or first file of a collection, and with it their number.
 * Only for files outside the Vault, like the Library.
 * @param {ReadyMadeFilters} filters
 */
export function countParams(filters) {
  const { unwatched, date, sort } = filters;
  return new URLSearchParams({
    limit: '1',
    vault: 'unvaulted',
    ...(unwatched && { unwatched: '1' }),
    ...(date && { date, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    ...(sort && { sort }),
    ...rangeParams({ ...NO_RANGES, ...filters }),
  });
}

/** The collections that have files, each with their number and a cover. */
export async function loadReadyMade() {
  const pages = await Promise.all(
    READY_MADE.map(({ filters }) => fetchMediaList(countParams(filters))),
  );
  return READY_MADE.map((item, index) => ({
    ...item,
    count: pages[index].total,
    cover: pages[index].files[0]?.url,
  })).filter(({ count }) => count > 0);
}

/** @returns {Promise<{people: FrequentPerson[]}>} */
export const loadFrequentPeople = () => requestJson('/api/media/frequent-people');
