// Browse filters mirrored into the URL (RC-84), so a filtered People, Library,
// Vault or Favorites view can be bookmarked, shared and restored with
// back/forward. Kept free of Svelte imports so the root test suite can load it.
//
// Each page lists its URL filters as definitions:
//   { key, param, empty, parse(raw) -> value | undefined, format(value) -> string | null }
// Only values that differ from `empty` are written; a param that is missing or
// doesn't parse reads back as `empty`. Params are written in definition order.

/**
 * @typedef {object} UrlFilterDef
 * @property {string} key Field in the page's filters object.
 * @property {string} param Query parameter name.
 * @property {unknown} empty The value that means "not filtering".
 * @property {(raw: string) => unknown} parse The filter value, or undefined when invalid.
 * @property {(value: any) => string | null} format The param value, or null to omit it.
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

const DATES = ['today', 'week', 'month', 'older'];

/** @type {UrlFilterDef[]} Library and Vault (MediaBrowser). */
export const LIBRARY_URL_FILTERS = [
  text('search', ''),
  flag('smart', 'smart', false, '1'),
  text('tag', null),
  choice('type', null, ['image', 'video']),
  choice('coverage', null, ['faces', 'no-faces', 'unscanned']),
  choice('date', '', DATES),
  choice('sort', 'date-desc', ['date-desc', 'date-asc', 'name']),
];

/** @type {UrlFilterDef[]} People (/). */
export const PEOPLE_URL_FILTERS = [
  text('search', ''),
  flag('hideSingles', 'singles', true, 'show'),
  flag('favoritesOnly', 'favorites', false, '1'),
  choice('vault', '', ['only', 'hide']),
  // The API's own default order is the empty sort value.
  choice('sort', 'count', { count: 'count', latest: 'latest', added: 'added', default: '' }),
  choice('date', '', DATES),
];

/** @type {UrlFilterDef[]} Favorites. */
export const FAVORITES_URL_FILTERS = [
  choice('type', null, ['image', 'video']),
  text('person', null),
  text('source', null),
  choice('date', '', DATES),
  choice('sort', 'date-desc', ['date-desc', 'date-asc', 'person']),
];

/**
 * @param {Record<string, any>} filters
 * @param {UrlFilterDef[]} defs
 * @returns {URLSearchParams}
 */
export function filtersToParams(filters, defs) {
  const params = new URLSearchParams();
  for (const def of defs) {
    const value = def.format(filters[def.key]);
    if (value !== null) params.set(def.param, value);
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
