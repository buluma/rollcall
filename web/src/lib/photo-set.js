// Photo sets: the API client and the text the viewer's panel shows. Kept free
// of Svelte imports so the root test suite can load it.
import { ApiError, requestJson } from './rollcall-api.js';

/**
 * @typedef {object} PhotoSet
 * @property {string} id
 * @property {'queued' | 'running' | 'ready' | 'failed'} state The server makes one at a time; the others are queued.
 * @property {number} done Moments of the video looked at so far.
 * @property {number} total 0 until the video has been opened.
 * @property {string | null} error
 * @property {{sec: number, preview: string}[]} photos `preview` is a data URL.
 */

/**
 * A set in the list of all that the server holds: its video, but not its photos.
 * @typedef {Omit<PhotoSet, 'photos'> & {url: string, photoCount: number}} PhotoSetSummary
 */

const BASE = '/api/media/photo-sets';
/** @param {unknown} body */
const post = (body) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** @param {string} url @returns {Promise<{set: PhotoSet | null}>} */
export const getPhotoSet = (url) => requestJson(`${BASE}?url=${encodeURIComponent(url)}`);
/** Oldest first. @returns {Promise<{sets: PhotoSetSummary[]}>} */
export const listPhotoSets = () => requestJson(`${BASE}/current`);
/** @param {string} url @returns {Promise<{set: PhotoSet}>} */
export const startPhotoSet = (url) => requestJson(BASE, post({ url }));
/**
 * @param {string} id
 * @param {number[]} photos Positions in the set.
 * @returns {Promise<{saved: {url: string}[], vaulted: boolean}>}
 */
export const savePhotoSet = (id, photos) =>
  requestJson(`${BASE}/${encodeURIComponent(id)}/save`, post({ photos }));
/** @param {string} id */
export const discardPhotoSet = (id) =>
  requestJson(`${BASE}/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** @param {number} count */
export const photoCount = (count) => `${count} photo${count === 1 ? '' : 's'}`;

/** @param {PhotoSetSummary} set */
export function photoSetStatusText({ state, done, total, photoCount: count }) {
  if (state === 'queued') return 'Photo set queued';
  if (state === 'failed') return 'Photo set failed';
  if (state === 'ready') return count ? `${photoCount(count)} to review` : 'No clear photos found';
  return total ? `Photo set ${Math.round((done / total) * 100)}%` : 'Starting photo set…';
}

/** @param {{saved: unknown[], vaulted: boolean}} result */
export const savedText = ({ saved, vaulted }) =>
  `Saved ${photoCount(saved.length)} to the ${vaulted ? 'Vault' : 'Library'}.`;

/** @param {unknown} error */
export function photoSetErrorText(error) {
  if (error instanceof ApiError && error.status === 403)
    return 'Unlock the Vault to make photos from this video.';
  return /** @type {Error} */ (error)?.message || 'Could not make a photo set.';
}
