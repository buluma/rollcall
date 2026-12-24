/* global $state -- Svelte rune, compiled away in .svelte.js modules */
// One media viewer for the whole app, mounted once in the root layout
// (MediaViewer.svelte). Pages open it with openViewer(files, startIndex,
// options), the same call shape as the legacy window.openLightbox, so a page
// switches over by changing one call.
//
// `files` is the page's own media list ([{ url, type, ... }]); the viewer
// keeps its own copy, so removing an item there never touches the page's
// state. `options` carries the page's handlers (favorite, delete, reverse
// search); `session` changes on every open so a slow handler from an earlier
// open can tell it no longer applies.
/**
 * A file the viewer can show: at least a url, plus whatever metadata the page has.
 * A video item can also point at a moment inside it: `startTime` opens it
 * there and `endTime` pauses it there, both in seconds (see video-range.js).
 * `detailsMissing` says its metadata could not be loaded, so that the info
 * panel does not present it as unknown.
 * @typedef {Partial<import('#lib/rollcall-api.js').MediaFile> & {url: string, startTime?: number, endTime?: number, detailsMissing?: boolean}} ViewerFile
 */
/**
 * @typedef {object} ViewerOptions
 * @property {{isFavorite: (url: string) => boolean, onToggleFavorite: (url: string) => unknown}} [favorite]
 * @property {{onDelete: (url: string) => boolean | Promise<boolean>}} [delete] Resolves true when the file was deleted.
 * @property {(file: ViewerFile) => unknown} [onReverseSearch]
 * @property {boolean} [playThrough] When an item's endTime is reached, go on to the next item (a moment album playing in order).
 * @property {boolean} [photoSet] Open with the photo set panel showing the set that is there, without starting one.
 */
/** @type {{open: boolean, files: ViewerFile[], index: number, options: ViewerOptions, session: number}} */
export const viewer = $state({ open: false, files: [], index: 0, options: {}, session: 0 });

/**
 * @param {ViewerFile[]} files
 * @param {number} [startIndex]
 * @param {ViewerOptions} [options]
 */
export function openViewer(files, startIndex = 0, options = {}) {
  const list = Array.isArray(files) ? [...files] : [];
  if (!list.length) return;
  viewer.files = list;
  viewer.index = Math.max(0, Math.min(Number(startIndex) || 0, list.length - 1));
  viewer.options = options || {};
  viewer.session += 1;
  viewer.open = true;
}

export function closeViewer() {
  viewer.open = false;
}
