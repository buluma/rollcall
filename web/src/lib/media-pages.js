// Pages of the media grid. Kept free of Svelte imports so the root test suite
// can load it.

/**
 * The files shown so far plus the next page. A file that arrives while someone
 * scrolls moves the rest down, so a page can start with files already shown.
 * @template {{url: string}} T
 * @param {T[]} shown @param {T[]} page
 * @returns {T[]}
 */
export function appendPage(shown, page) {
  const urls = new Set(shown.map((file) => file.url));
  return [...shown, ...page.filter((file) => !urls.has(file.url))];
}
