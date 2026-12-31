// Size, length and date ranges for the Search page (RC-122). Kept free of Svelte
// imports so the root test suite can load it.

/** @typedef {{minMb: number | null, maxMb: number | null}} SizeRange */
/** @typedef {{minSec: number | null, maxSec: number | null}} LengthRange */
/** @typedef {SizeRange & LengthRange & {from: string, to: string}} SearchRanges */

const MB = 1024 * 1024;

/**
 * One-click sizes. A file of exactly 10 MB counts as above 10 MB, not below.
 * @type {(SizeRange & {label: string})[]}
 */
export const SIZE_PRESETS = [
  { label: 'Any size', minMb: null, maxMb: null },
  { label: 'Below 1 MB', minMb: null, maxMb: 1 },
  { label: 'Below 10 MB', minMb: null, maxMb: 10 },
  { label: 'Above 10 MB', minMb: 10, maxMb: null },
  { label: 'Above 50 MB', minMb: 50, maxMb: null },
  { label: 'Above 100 MB', minMb: 100, maxMb: null },
];

/** @type {(LengthRange & {label: string})[]} One-click video lengths. */
export const LENGTH_PRESETS = [
  { label: 'Any length', minSec: null, maxSec: null },
  { label: 'Under 15 s', minSec: null, maxSec: 15 },
  { label: 'Under 1 min', minSec: null, maxSec: 60 },
  { label: 'Over 1 min', minSec: 60, maxSec: null },
  { label: 'Over 3 min', minSec: 180, maxSec: null },
  { label: 'Over 10 min', minSec: 600, maxSec: null },
];

/**
 * The preset that is exactly the range in `filters`, if one is.
 * @template {{label: string}} T
 * @param {T[]} presets @param {Record<string, any>} filters
 * @returns {T | undefined}
 */
export function activePreset(presets, filters) {
  return presets.find((preset) =>
    Object.entries(preset).every(([key, value]) => key === 'label' || filters[key] === value),
  );
}

/** Whether a value is a size or length that can be filtered by. @param {unknown} value */
const isAmount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * The size range in saved filters; what is missing or invalid is not a limit.
 * @param {{minMb?: unknown, maxMb?: unknown}} saved @returns {SizeRange}
 */
export function savedSizes({ minMb, maxMb }) {
  return orderedSizes({
    minMb: isAmount(minMb) ? /** @type {number} */ (minMb) : null,
    maxMb: isAmount(maxMb) ? /** @type {number} */ (maxMb) : null,
  });
}

/**
 * A range typed the wrong way round is turned the right way, as it could never
 * match anything.
 * @param {SizeRange} range @returns {SizeRange}
 */
export function orderedSizes({ minMb, maxMb }) {
  return minMb !== null && maxMb !== null && minMb > maxMb
    ? { minMb: maxMb, maxMb: minMb }
    : { minMb, maxMb };
}

/**
 * Seconds from "1:30" or "1:02:03", or from a plain number of minutes. Null
 * when it is neither.
 * @param {string} text
 */
export function parseLength(text) {
  const value = text.trim();
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 60);
  const clock = /^(?:(\d+):(?=\d\d:))?(\d+):([0-5]\d)$/.exec(value);
  if (!clock) return null;
  return Number(clock[1] || 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
}

/**
 * Unix seconds at the start of a YYYY-MM-DD day in the browser's time zone.
 * @param {string} day @param {number} [plusDays]
 */
function dayStart(day, plusDays = 0) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date + plusDays).getTime() / 1000;
}

/**
 * The /media-list parameters for the ranges that are set.
 * @param {SearchRanges} filters
 * @returns {Record<string, number>}
 */
export function rangeParams({ minMb, maxMb, minSec, maxSec, from, to }) {
  return {
    ...(minMb !== null && { minSize: Math.round(minMb * MB) }),
    ...(maxMb !== null && { maxSize: Math.round(maxMb * MB) }),
    ...(minSec !== null && { minDuration: minSec }),
    ...(maxSec !== null && { maxDuration: maxSec }),
    ...(from && { from: dayStart(from) }),
    ...(to && { to: dayStart(to, 1) }),
  };
}

/**
 * What to know about the results of "Likely outdoors" (RC-181), or nothing when
 * the server did not apply it.
 * @param {{total: number, embedded: number} | null} status
 */
export function outdoorsNote(status) {
  if (!status) return '';
  const missing = status.total - status.embedded;
  const note =
    'Likely outdoors is a suggestion: it is rarely wrong, but misses many outdoor files. A video is judged by its thumbnail.';
  if (missing <= 0) return note;
  return missing === 1
    ? `${note} 1 file is left out because Rollcall has not analysed its picture.`
    : `${note} ${missing.toLocaleString()} files are left out because Rollcall has not analysed their pictures.`;
}
