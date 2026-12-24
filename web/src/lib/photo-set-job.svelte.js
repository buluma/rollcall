/* global $state -- Svelte rune, compiled away in .svelte.js modules */
// The photo sets the server holds, oldest first and at most one per video.
// Shared so the sidebar can name those videos and their cards can carry a badge
// on any page.
// The sidebar's PhotoSetIndicator keeps it up to date.
import { listPhotoSets } from './photo-set.js';

/** @type {{sets: import('./photo-set.js').PhotoSetSummary[]}} */
export const photoSetJob = $state({ sets: [] });
// Requests are numbered as they are sent. Only an answer to one after `settled`
// counts, so answers that arrive out of order cannot bring back an older state.
let sent = 0;
let settled = 0;

// The regular check. A slow answer still counts while a newer check is on its
// way; otherwise the marks would freeze whenever answers take longer than the
// time between checks.
export async function pollPhotoSetJob() {
  const mine = ++sent;
  try {
    // An indexer from before the queue answers without `sets`.
    const { sets = [] } = await listPhotoSets();
    if (mine <= settled) return;
    settled = mine;
    photoSetJob.sets = sets;
  } catch {
    // Keep what is shown; the next check tries again.
  }
}

// For when something just changed: an answer from before that no longer counts.
export function refreshPhotoSetJob() {
  settled = sent;
  return pollPhotoSetJob();
}

// Drops what is shown right away, then asks what may still be shown.
export function resetPhotoSetJob() {
  photoSetJob.sets = [];
  return refreshPhotoSetJob();
}
