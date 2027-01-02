// Browse filters mirrored into the URL (RC-84), so a filtered People, Library,
// Vault or Favorites view can be bookmarked, shared and restored with
// back/forward. Kept free of Svelte imports so the root test suite can load it.
//
// Each page lists its URL filters as definitions:
//   { key, param, empty, parse(raw) -> value | undefined, format(value) -> string | null }
// With `many`, the value is a list and the param is repeated, once per item.
// Only values that differ from `empty` are written; a param that is missing or
// doesn't parse reads back as `empty`. Params are written in definition order.

/**
 * @typedef {object} UrlFilterDef
 * @property {string} key Field in the page's filters object.
 * @property {string} param Query parameter name.
 * @property {unknown} empty The value that means "not filtering".
 * @property {(raw: string) => unknown} parse The filter value, or undefined when invalid.
 * @property {(value: any) => string | null} format The param value, or null to omit it.
 * @property {boolean} [many] The value is a list; parse and format get one item of it.
 */

/**
 * Free text (search, tag, person, source). Blank values are never written.
 * @param {string} key @param {unknown} empty @returns {UrlFilterDef}
 */
function text(key, empty, param = key) {
  return {
    key,
    param,
    empty,
    parse: (raw) => (raw.trim() ? raw : undefined),
    format: (value) => (typeof value === 'string' && value.trim() ? value : null),
  };
}

/**
 * Any number of names or ids, each in a param of its own.
 * @param {string} key @param {string} param @returns {UrlFilterDef}
 */
function list(key, param) {
  return { ...text(key, [], param), many: true };
}

/**
 * One of a fixed set of values. `values` maps param values to filter values;
 * a plain list uses the same spelling for both.
 * @param {string} key @param {unknown} empty @param {string[] | Record<string, unknown>} values
 * @returns {UrlFilterDef}
 */
function choice(key, empty, values, param = key) {
  const map = Array.isArray(values)
    ? Object.fromEntries(values.map((value) => [value, value]))
    : values;
  const entries = Object.entries(map);
  return {
    key,
    param,
    empty,
    parse: (raw) => (Object.hasOwn(map, raw) ? map[raw] : undefined),
    format: (value) => {
      if (value === empty) return null;
      const entry = entries.find(([, item]) => item === value);
      return entry ? entry[0] : null;
    },
  };
}

/**
 * A boolean written as `param=on` only when it differs from its default.
 * @param {string} key @param {string} param @param {boolean} empty @param {string} on
 * @returns {UrlFilterDef}
 */
function flag(key, param, empty, on) {
  return choice(key, empty, { [on]: !empty }, param);
}

/**
 * A size or length, 0 or more.
 * @param {string} key @returns {UrlFilterDef}
 */
function amount(key) {
  return {
    key,
    param: key,
    empty: null,
    parse: (raw) => (/^\d+(\.\d+)?$/.test(raw) ? Number(raw) : undefined),
    format: (value) => (typeof value === 'number' ? String(value) : null),
  };
}

/**
 * A calendar day as YYYY-MM-DD, the value a date input uses.
 * @param {string} key @returns {UrlFilterDef}
 */
function day(key) {
  const valid = (/** @type {string} */ raw) => {
    const time = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(raw) : NaN;
    // Date.parse rolls 31 February over instead of refusing it.
    return !Number.isNaN(time) && new Date(time).toISOString().startsWith(raw);
  };
  return {
    key,
    param: key,
    empty: '',
    parse: (raw) => (valid(raw) ? raw : undefined),
    format: (value) => value || null,
  };
}

const DATES = ['today', 'week', 'month', 'older'];
const MEDIA_DATES = [...DATES, 'on-this-day'];
const GALLERY_SORTS = ['date-desc', 'date-asc', 'added', 'name', 'size-desc', 'size-asc'];

/** @type {UrlFilterDef[]} What the Library and Vault filters share. */
export const LIBRARY_URL_FILTERS = [
  text('search', ''),
  flag('smart', 'smart', false, '1'),
  text('tag', null),
  choice('type', null, ['image', 'video']),
  choice('coverage', null, ['faces', 'no-faces', 'unscanned']),
  amount('minMb'),
  amount('maxMb'),
  choice('date', '', MEDIA_DATES),
  choice('sort', 'date-desc', GALLERY_SORTS),
];

/** @type {UrlFilterDef[]} Library and Vault, with the unwatched, length, people and favorites filters. */
export const GALLERY_URL_FILTERS = [
  ...LIBRARY_URL_FILTERS,
  flag('unwatched', 'unwatched', false, '1'),
  amount('minSec'),
  amount('maxSec'),
  list('people', 'person'),
  flag('favoritesOnly', 'favorites', false, '1'),
];

/**
 * `tag` belongs to the hashtag album address. Smart albums previously wrote
 * their saved criteria to the ordinary query params, so use filter- params
 * for refinements to distinguish newer bookmarks from those links.
 * @param {boolean} smartAlbum
 * @param {unknown} savedSort
 * @returns {UrlFilterDef[]}
 */
export function albumBrowseUrlFilters(smartAlbum, savedSort) {
  return GALLERY_URL_FILTERS.map((def) => {
    if (smartAlbum && def.key === 'sort') {
      const defaultSort =
        typeof savedSort === 'string' && GALLERY_SORTS.includes(savedSort)
          ? savedSort
          : 'date-desc';
      return choice('sort', defaultSort, GALLERY_SORTS);
    }
    return smartAlbum || def.key === 'tag' ? { ...def, param: `filter-${def.param}` } : def;
  });
}

/** @type {UrlFilterDef[]} Search (MediaBrowser, RC-122). */
export const SEARCH_URL_FILTERS = [
  text('search', ''),
  flag('smart', 'smart', false, '1'),
  choice('vault', '', { library: 'unvaulted', vault: 'vaulted' }, 'in'),
  text('tag', null),
  text('label', null),
  choice('place', null, ['outdoors']),
  choice('type', null, ['image', 'video']),
  choice('coverage', null, ['faces', 'no-faces', 'unscanned']),
  amount('minMb'),
  amount('maxMb'),
  amount('minSec'),
  amount('maxSec'),
  choice('date', '', MEDIA_DATES),
  day('from'),
  day('to'),
  choice('sort', 'date-desc', [
    'date-desc',
    'date-asc',
    'added',
    'name',
    'size-desc',
    'size-asc',
    'duration-desc',
    'duration-asc',
  ]),
];

/** @type {UrlFilterDef[]} People (/). */
export const PEOPLE_URL_FILTERS = [
  text('search', ''),
  flag('hideSingles', 'singles', true, 'show'),
  flag('favoritesOnly', 'favorites', false, '1'),
  choice('group', '', ['unnamed', 'review']),
  choice('vault', '', ['only', 'hide']),
  // The API's own default order is the empty sort value.
  choice('sort', 'count', { count: 'count', latest: 'latest', added: 'added', default: '' }),
  choice('date', '', DATES),
];

/** @type {UrlFilterDef[]} Favorites (MediaBrowser). */
export const FAVORITES_URL_FILTERS = [
  text('search', ''),
  flag('smart', 'smart', false, '1'),
  text('tag', null),
  choice('type', null, ['image', 'video']),
  choice('coverage', null, ['faces', 'no-faces', 'unscanned']),
  list('people', 'person'),
  text('source', null),
  amount('minMb'),
  amount('maxMb'),
  choice('date', '', MEDIA_DATES),
  choice('sort', 'date-desc', [
    'date-desc',
    'date-asc',
    'added',
    'name',
    'person',
    'size-desc',
    'size-asc',
  ]),
];

/**
 * @param {Record<string, any>} filters
 * @param {UrlFilterDef[]} defs
 * @returns {URLSearchParams}
 */
export function filtersToParams(filters, defs) {
  const params = new URLSearchParams();
  for (const def of defs) {
    for (const item of def.many ? filters[def.key] || [] : [filters[def.key]]) {
      const value = def.format(item);
      if (value !== null) params.append(def.param, value);
    }
  }
  return params;
}

/**
 * Every filter in `defs`, read from `params`; missing or invalid ones are empty.
 * @param {URLSearchParams} params
 * @param {UrlFilterDef[]} defs
 * @returns {Record<string, any>}
 */
export function filtersFromParams(params, defs) {
  /** @type {Record<string, any>} */
  const filters = {};
  for (const def of defs) {
    if (def.many) {
      const items = params.getAll(def.param).map(def.parse);
      filters[def.key] = [...new Set(items.filter((item) => item !== undefined))];
      continue;
    }
    const raw = params.get(def.param);
    const value = raw === null ? undefined : def.parse(raw);
    filters[def.key] = value === undefined ? def.empty : value;
  }
  return filters;
}

/**
 * Whether the URL carries any of this page's filter params.
 * @param {URLSearchParams} params
 * @param {UrlFilterDef[]} defs
 */
export function filterParamsPresent(params, defs) {
  return defs.some((def) => params.has(def.param));
}

/**
 * `url` as a path with its filter params replaced by `filters`. Other params
 * stay (ahead of the filters), except those named in `drop`.
 * @param {URL} url
 * @param {Record<string, any>} filters
 * @param {UrlFilterDef[]} defs
 * @param {string[]} [drop]
 * @returns {string}
 */
export function urlWithFilters(url, filters, defs, drop = []) {
  const params = new URLSearchParams(url.search);
  for (const def of defs) params.delete(def.param);
  for (const name of drop) params.delete(name);
  for (const [name, value] of filtersToParams(filters, defs)) params.append(name, value);
  const query = params.toString();
  return `${url.pathname}${query ? `?${query}` : ''}${url.hash}`;
}
