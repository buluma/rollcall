// Active-filter pills for the People, Library and Favorites filter bars
// (RC-82): which filters are set, a readable label for each, and how to
// clear one. Kept free of Svelte imports so the root test suite can load it.
//
// Each page describes its filters as a list of definitions:
//   { key, empty, label(value, filters) -> string }
// A filter is active when its value differs from `empty` (and isn't blank).

import { formatTimestamp } from './media-format.js';

const DATE_LABELS = {
  today: 'Today',
  week: 'Last 7 days',
  month: 'Last 30 days',
  older: 'Older',
};
const TYPE_LABELS = { image: 'Photos', video: 'Videos' };
const COVERAGE_LABELS = { faces: 'Has faces', 'no-faces': 'No faces', unscanned: 'Unscanned' };

/** @param {Record<string, string>} labels @param {unknown} value */
const named = (labels, value) => labels[/** @type {string} */ (value)] || String(value);

/**
 * @typedef {object} PillDef
 * @property {string} key
 * @property {unknown} empty The value that means "not filtering".
 * @property {(value: any, filters: Record<string, any>) => string} label
 */

/** @type {PillDef} */
const DATE = { key: 'date', empty: '', label: (value) => `Date: ${named(DATE_LABELS, value)}` };
/** @type {PillDef} */
const TYPE = { key: 'type', empty: null, label: (value) => `Type: ${named(TYPE_LABELS, value)}` };

/** @type {PillDef[]} */
export const SIZE_PILLS = [
  { key: 'minMb', empty: null, label: (value) => `Above ${value} MB` },
  { key: 'maxMb', empty: null, label: (value) => `Below ${value} MB` },
];

/** @type {PillDef[]} */
export const LIBRARY_PILLS = [
  {
    key: 'search',
    empty: '',
    label: (value, filters) =>
      `${filters.smart ? 'Smart search' : 'Search'}: ${String(value).trim()}`,
  },
  DATE,
  { key: 'tag', empty: null, label: (value) => `Tag: ${value}` },
  TYPE,
  { key: 'coverage', empty: null, label: (value) => `Faces: ${named(COVERAGE_LABELS, value)}` },
  ...SIZE_PILLS,
];

/** @type {PillDef[]} */
export const GALLERY_PILLS = [
  ...LIBRARY_PILLS,
  { key: 'person', empty: null, label: (_, filters) => filters.personName || 'Selected person' },
  { key: 'favoritesOnly', empty: false, label: () => 'Favorites only' },
];

/** @type {PillDef[]} The Library's filters plus the Search page's own (RC-122). */
export const SEARCH_PILLS = [
  {
    key: 'vault',
    empty: '',
    label: (value) => `In: ${value === 'vaulted' ? 'Vault' : 'Library'}`,
  },
  ...LIBRARY_PILLS,
  { key: 'label', empty: null, label: (value) => `On screen: ${value}` },
  { key: 'place', empty: null, label: () => 'Likely outdoors' },
  { key: 'minSec', empty: null, label: (value) => `Longer than ${formatTimestamp(value)}` },
  { key: 'maxSec', empty: null, label: (value) => `Shorter than ${formatTimestamp(value)}` },
  { key: 'from', empty: '', label: (value) => `From ${value}` },
  { key: 'to', empty: '', label: (value) => `Until ${value}` },
];

/** @type {PillDef[]} */
export const PEOPLE_PILLS = [
  { key: 'search', empty: '', label: (value) => `Search: ${String(value).trim()}` },
  { key: 'hideSingles', empty: false, label: () => 'Hiding people with one match' },
  { key: 'group', empty: '', label: (value) => (value === 'review' ? 'Needs review' : 'Unnamed') },
  { key: 'favoritesOnly', empty: false, label: () => 'Favorites only' },
  {
    key: 'vault',
    empty: '',
    label: (value) => (value === 'only' ? 'Vault only' : 'Hiding Vault-only people'),
  },
  DATE,
];

/** @type {PillDef[]} */
export const FAVORITES_PILLS = [
  TYPE,
  { key: 'person', empty: null, label: (value) => `Person: ${value}` },
  { key: 'source', empty: null, label: (value) => `Source: ${value}` },
  ...SIZE_PILLS,
  DATE,
];

/** @param {unknown} value @param {unknown} empty */
function isActive(value, empty) {
  if (value === undefined || value === null || value === empty) return false;
  return typeof value !== 'string' || value.trim() !== '';
}

/**
 * @param {Record<string, any>} filters
 * @param {PillDef[]} defs
 * @returns {{key: string, label: string}[]}
 */
export function activePills(filters, defs) {
  return defs
    .filter((def) => isActive(filters[def.key], def.empty))
    .map((def) => ({ key: def.key, label: def.label(filters[def.key], filters) }));
}

/**
 * A copy of `filters` with one filter set back to its empty value.
 * @template {Record<string, any>} T
 * @param {T} filters
 * @param {string} key
 * @param {PillDef[]} defs
 * @returns {T}
 */
export function resetPill(filters, key, defs) {
  const def = defs.find((item) => item.key === key);
  return def ? { ...filters, [key]: def.empty } : filters;
}
