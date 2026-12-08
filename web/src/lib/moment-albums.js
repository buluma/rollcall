// Moment Albums (RC-76): the API client and the small pure helpers the viewer
// and album pages share. Kept free of Svelte imports so the root test suite
// can load it.
import { requestJson } from './rollcall-api.js';

/**
 * @typedef {object} MomentEntry
 * @property {string} id
 * @property {string} mediaUrl
 * @property {number} start
 * @property {number} end
 * @property {string | null} title
 * @property {'video' | 'image'} [type]
 * @property {boolean} [missing] The source file is no longer in the library.
 */
/**
 * @typedef {object} MomentAlbum
 * @property {string} id
 * @property {string} name
 * @property {number} entryCount Entries the caller can see.
 * @property {{mediaUrl: string, start: number} | null} cover
 * @property {MomentEntry[]} [entries] Only on a single album.
 */

// How long a new moment runs from the playhead before the user adjusts it.
export const DEFAULT_MOMENT_SECONDS = 5;

const tenth = (/** @type {number} */ value) => Math.round(value * 10) / 10;

/**
 * A starting range for a new moment at the playhead, kept inside the clip.
 * @param {number} current
 * @param {number} duration NaN while the video's metadata is loading.
 */
export function initialRange(current, duration) {
  const known = Number.isFinite(duration) && duration > 0;
  let start = tenth(Number.isFinite(current) && current > 0 ? current : 0);
  let end = start + DEFAULT_MOMENT_SECONDS;
  if (known) {
    end = Math.min(end, duration);
    // At the very end there's nothing after the playhead; take what's before it.
    if (end - start < 0.1) start = Math.max(0, duration - DEFAULT_MOMENT_SECONDS);
  }
  return { start: tenth(start), end: tenth(end) };
}

/**
 * A time inside a clip as m:ss, with tenths when the time has them.
 * @param {number} seconds
 */
export function formatClock(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
  const rounded = tenth(seconds);
  const minutes = Math.floor(rounded / 60);
  const rest = rounded - minutes * 60;
  const whole = Math.floor(rest);
  const fraction = Math.round((rest - whole) * 10);
  return `${minutes}:${String(whole).padStart(2, '0')}${fraction ? `.${fraction}` : ''}`;
}

/**
 * A cover-size thumbnail of the frame at a moment's start. The server renders
 * frames only at times something points at, such as a saved moment's start.
 * @param {string} mediaUrl
 * @param {number} start
 */
export function momentThumbUrl(mediaUrl, start) {
  return `${mediaUrl.replace(/^\/media-files\//, '/api/media/thumb/')}?full=1&frame=${start}`;
}

const BASE = '/api/media/moment-albums';
const album = (/** @type {string} */ id) => `${BASE}/${encodeURIComponent(id)}`;
const entry = (/** @type {string} */ albumId, /** @type {string} */ entryId) =>
  `${album(albumId)}/entries/${encodeURIComponent(entryId)}`;
/** @param {string} method @param {unknown} body */
const send = (method, body) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** @returns {Promise<{albums: MomentAlbum[]}>} */
export const listMomentAlbums = () => requestJson(BASE);
/** @param {string} name @returns {Promise<{album: MomentAlbum}>} */
export const createMomentAlbum = (name) => requestJson(BASE, send('POST', { name }));
/** @param {string} id @returns {Promise<{album: MomentAlbum}>} */
export const getMomentAlbum = (id) => requestJson(album(id));
/** @param {string} id @param {string} name @returns {Promise<{album: MomentAlbum}>} */
export const renameMomentAlbum = (id, name) => requestJson(album(id), send('PATCH', { name }));
/** @param {string} id */
export const deleteMomentAlbum = (id) => requestJson(album(id), { method: 'DELETE' });
/**
 * @param {string} albumId
 * @param {{mediaUrl: string, start: number, end: number, title?: string | null}} moment
 * @returns {Promise<{entry: MomentEntry}>}
 */
export const addMoment = (albumId, moment) =>
  requestJson(`${album(albumId)}/entries`, send('POST', moment));
/**
 * @param {string} albumId
 * @param {string} entryId
 * @param {{start?: number, end?: number, title?: string | null}} changes
 * @returns {Promise<{entry: MomentEntry}>}
 */
export const updateMoment = (albumId, entryId, changes) =>
  requestJson(entry(albumId, entryId), send('PATCH', changes));
/** @param {string} albumId @param {string} entryId */
export const removeMoment = (albumId, entryId) =>
  requestJson(entry(albumId, entryId), { method: 'DELETE' });
/** @param {string} albumId @param {string[]} entryIds @returns {Promise<{album: MomentAlbum}>} */
export const reorderMoments = (albumId, entryIds) =>
  requestJson(`${album(albumId)}/order`, send('PUT', { entryIds }));
