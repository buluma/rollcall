// Filtering and sorting a list of files by size in the browser, for pages that
// already have all of them. Kept free of Svelte imports so the root test suite
// can load it.
import { rangeParams, SIZE_PRESETS } from './search-filters.js';

/** @typedef {(typeof SIZE_PRESETS)[number]} SizePreset */

/** The size choice with this label, or the one that filters nothing. @param {unknown} label */
export function sizePreset(label) {
  return SIZE_PRESETS.find((preset) => preset.label === label) || SIZE_PRESETS[0];
}

const ANY_RANGE = { minMb: null, maxMb: null, minSec: null, maxSec: null, from: '', to: '' };

/**
 * Whether a file is in the range, with the same edges as a search.
 * @param {{size?: number}} file @param {SizePreset} preset
 */
export function hasSize({ size }, preset) {
  const { minSize, maxSize } = rangeParams({ ...ANY_RANGE, ...preset });
  if (minSize === undefined && maxSize === undefined) return true;
  return size !== undefined && size >= (minSize ?? 0) && size < (maxSize ?? Infinity);
}

/**
 * Sorts by size, 'size-desc' or 'size-asc'. Files with the same `groupOf` count
 * as one with their total size and stay together in their own order. Where no
 * size is known they go last, whichever way it sorts.
 * @template {{size?: number}} T
 * @param {T[]} files @param {string} sort @param {(file: T) => string} groupOf
 * @returns {T[]}
 */
export function sortBySize(files, sort, groupOf) {
  /** @type {Map<string, {files: T[], size: number | null}>} */
  const groups = new Map();
  for (const file of files) {
    const key = groupOf(file);
    const group = groups.get(key) || { files: [], size: null };
    group.files.push(file);
    if (file.size !== undefined) group.size = (group.size ?? 0) + file.size;
    groups.set(key, group);
  }
  const direction = sort === 'size-asc' ? 1 : -1;
  return [...groups.values()]
    .sort((a, b) => {
      if (a.size === null || b.size === null)
        return Number(a.size === null) - Number(b.size === null);
      return direction * (a.size - b.size);
    })
    .flatMap((group) => group.files);
}
