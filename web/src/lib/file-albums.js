// Albums of picked files (RC-196): the API client and the small pure helpers
// the pages share. Kept free of Svelte imports so the root test suite can load it.
import { formatNumber } from './library-summary.js';
import { requestJson } from './rollcall-api.js';

/**
 * @typedef {object} FileAlbum
 * @property {string} id
 * @property {string} name
 * @property {number} count Files the caller can see.
 * @property {string | null} cover Media URL of the newest of those.
 */
/** @typedef {{added: number, already: number, missing: number, error?: unknown}} AddResult */

// The most files the server takes in one request.
const FILES_AT_ONCE = 500;
const BASE = '/api/media/file-albums';
const album = (/** @type {string} */ id) => `${BASE}/${encodeURIComponent(id)}`;
/** @param {string} method @param {unknown} body */
const send = (method, body) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** @returns {Promise<{albums: FileAlbum[]}>} */
export const listFileAlbums = () => requestJson(BASE);
/** @param {string} id @returns {Promise<{album: FileAlbum}>} */
export const getFileAlbum = (id) => requestJson(album(id));
/** @param {string} name @returns {Promise<{album: FileAlbum}>} */
export const createFileAlbum = (name) => requestJson(BASE, send('POST', { name }));
/** @param {string} id @param {string} name @returns {Promise<{album: FileAlbum}>} */
export const renameFileAlbum = (id, name) => requestJson(album(id), send('PATCH', { name }));
/** @param {string} id */
export const deleteFileAlbum = (id) => requestJson(album(id), { method: 'DELETE' });

/**
 * Sends the files in parts and adds up the counts in the answers. When a later
 * part fails, `error` comes with what was done until then.
 * @param {string} method @param {string} id @param {string[]} urls @param {Record<string, number>} totals
 */
async function sendFiles(method, id, urls, totals) {
  for (let offset = 0; offset < urls.length; offset += FILES_AT_ONCE) {
    const part = urls.slice(offset, offset + FILES_AT_ONCE);
    try {
      const result = await requestJson(`${album(id)}/files`, send(method, { urls: part }));
      for (const key of Object.keys(totals)) totals[key] += result[key];
    } catch (error) {
      if (!offset) throw error;
      return { ...totals, error };
    }
  }
  return totals;
}

/** @param {string} id @param {string[]} urls */
export const addToAlbum = (id, urls) =>
  /** @type {Promise<AddResult>} */ (
    sendFiles('POST', id, urls, { added: 0, already: 0, missing: 0 })
  );
/** @param {string} id @param {string[]} urls */
export const removeFromAlbum = (id, urls) =>
  /** @type {Promise<{removed: number, error?: unknown}>} */ (
    sendFiles('DELETE', id, urls, { removed: 0 })
  );

export const countFiles = (/** @type {number} */ count) =>
  `${formatNumber(count)} file${count === 1 ? '' : 's'}`;

/** @param {AddResult} result @param {string} name */
export function addedSummary({ added, already, missing }, name) {
  const rest = [
    already ? `${formatNumber(already)} already in it` : '',
    missing ? `${formatNumber(missing)} not found` : '',
  ].filter(Boolean);
  const done = added ? `Added ${countFiles(added)} to` : 'Nothing new for';
  return `${done} “${name}”${rest.length ? ` (${rest.join(', ')})` : ''}.`;
}

/** @param {string} mediaUrl */
export const coverUrl = (mediaUrl) =>
  `${mediaUrl.replace(/^\/media-files\//, '/api/media/thumb/')}?full=1`;
