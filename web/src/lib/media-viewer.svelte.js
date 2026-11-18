// @ts-nocheck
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
export const viewer = $state({ open: false, files: [], index: 0, options: {}, session: 0 });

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
