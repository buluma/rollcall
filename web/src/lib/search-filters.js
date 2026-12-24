// Size and date ranges for the Search page (RC-122). Kept free of Svelte
// imports so the root test suite can load it.

/** @typedef {{minMb: number | null, maxMb: number | null}} SizeRange */
/** @typedef {SizeRange & {from: string, to: string}} SearchRanges */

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

/** @param {SizeRange} filters */
export function activeSizePreset({ minMb, maxMb }) {
  return SIZE_PRESETS.find((preset) => preset.minMb === minMb && preset.maxMb === maxMb);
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
export function rangeParams({ minMb, maxMb, from, to }) {
  return {
    ...(minMb !== null && { minSize: Math.round(minMb * MB) }),
    ...(maxMb !== null && { maxSize: Math.round(maxMb * MB) }),
    ...(from && { from: dayStart(from) }),
    ...(to && { to: dayStart(to, 1) }),
  };
}
