// Selecting files in the media grid. Kept free of Svelte imports so the root
// test suite can load it.

/**
 * The local day a post date falls on, keyed like the server's dayCounts
 * (2025-3-1), or null without a date.
 * @param {unknown} createdAt Unix seconds.
 */
export function localDay(createdAt) {
  const timestamp = Number(createdAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const date = new Date(timestamp * 1000);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/**
 * The urls from one file to another in the order shown, both included and in
 * either direction. Empty when one of them is not in the list.
 * @param {{url: string}[]} files @param {string} from @param {string} to
 */
export function urlsBetween(files, from, to) {
  const start = files.findIndex((file) => file.url === from);
  const end = files.findIndex((file) => file.url === to);
  if (start < 0 || end < 0) return [];
  return files.slice(Math.min(start, end), Math.max(start, end) + 1).map((file) => file.url);
}

/**
 * @param {string[]} selected @param {string[]} urls @param {boolean} add
 * @returns {string[]} The selection with these urls added or taken out.
 */
export function withUrls(selected, urls, add) {
  if (add) return [...new Set([...selected, ...urls])];
  const dropped = new Set(urls);
  return selected.filter((url) => !dropped.has(url));
}
