/* global $state -- Svelte rune, compiled away in .svelte.js modules */
// The one photo set the server holds, whichever video it belongs to. Shared so
// the sidebar can name that video and its card can carry a badge on any page.
// The sidebar's PhotoSetIndicator keeps it up to date.
import { getCurrentPhotoSet } from './photo-set.js';

/** @type {{current: import('./photo-set.js').CurrentPhotoSet | null}} */
export const photoSetJob = $state({ current: null });
let revision = 0;

export async function refreshPhotoSetJob() {
  const mine = ++revision;
  try {
    const { set } = await getCurrentPhotoSet();
    // An answer from before a newer request may name a set that is gone.
    if (mine === revision) photoSetJob.current = set;
  } catch {
    // Keep what is shown; the next check tries again.
  }
}

// Drops what is shown right away, then asks what may still be shown.
export function resetPhotoSetJob() {
  photoSetJob.current = null;
  return refreshPhotoSetJob();
}
