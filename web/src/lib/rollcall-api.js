/**
 * @typedef {object} MediaProvenance
 * @property {'upload' | 'download' | 'filesystem' | 'photo-set'} method
 * @property {number | null} arrivedAt
 * @property {'imported' | 'discovered' | 'estimated' | 'unknown'} arrivalBasis
 * @property {string | null} importJobId
 * @property {string | null} sourceUrl
 * @property {string | null} sourceAccount
 * @property {string | null} originalName
 */

/**
 * A site, @handle or app name OCR read in several files.
 * @typedef {object} ScreenLabel
 * @property {string} label
 * @property {'site' | 'handle' | 'app'} kind
 * @property {number} count Files showing it.
 * @property {string[]} covers Media URLs of its newest files.
 */

/**
 * @typedef {object} MediaFile
 * @property {{id:string, name:string, faceUrl:string | null}[]} [people]
 * @property {string} url
 * @property {'image' | 'video'} type
 * @property {number} [size] In bytes.
 * @property {number} [duration] A video's length in seconds.
 * @property {number} [ratio] Width / height of its card picture, in a gallery or on a person's page. Missing while it has none.
 * @property {number} [createdAt]
 * @property {{name?: string | null, handle?: string | null, avatarUrl?: string | null}} [author]
 * @property {string} [coverUrl]
 * @property {string} [description]
 * @property {string} [sourceUrl]
 * @property {Partial<Record<'likes' | 'plays' | 'shares' | 'comments' | 'downloads' | 'collects', number | null>>} [stats]
 * @property {MediaProvenance} [provenance]
 * @property {number} [inboxReviewedAt]
 * @property {string} [vaultId]
 * @property {string} [originalName]
 * @property {string} [sha256]
 * @property {number} [uploadedAt]
 * @property {string} [indexStatus]
 * @property {number} [score]
 * @property {number} [outdoorScore] How clearly it was taken outdoors, when filtered by that.
 * @property {{id: string, title: string | null, author: string | null, original: boolean | null}} [music] The TikTok sound the post uses (Sound Trails).
 * @property {{t: number | null, snippet: string}} [textMatch] Where a plain search's text was seen on screen; t is a video time in seconds.
 * @property {{t: number}} [sceneMatch] The time in seconds of the scene a smart search matched, when that is not the thumbnail.
 */

/**
 * @typedef {object} MediaListPage
 * @property {{createdAt: number, offset: number}[]} [months]
 * @property {Record<string, number>} [dayCounts] Files per local day in the whole result, keyed like 2025-3-1.
 * @property {string[]} [sources] Where the favorites came from, for favoritesOnly.
 * @property {MediaFile[]} files
 * @property {number} total
 * @property {{vaulted: number, unvaulted: number}} vaultCounts
 * @property {{image: number, video: number}} typeCounts
 * @property {number} offset
 * @property {number} limit
 * @property {{total: number, embedded: number}} [smart] CLIP coverage for smart searches.
 * @property {{total: number, embedded: number}} [outdoors] CLIP coverage for place=outdoors.
 */

/** @typedef {{url: string, ok: boolean, rel?: string, error?: string, status?: number}} BatchDeleteItem */
/**
 * A resolved batch-delete response. A batch that could not run comes back as a
 * non-2xx status, which requestJson() throws as an ApiError, so a resolved
 * value always has `ok: true`; individual files can still fail.
 * @typedef {object} BatchDeleteResult
 * @property {true} ok
 * @property {number} deleted
 * @property {number} total
 * @property {BatchDeleteItem[]} results
 */

/** @typedef {{deleted: string[], failed: string[]}} BatchDeleteOutcome */

/** @typedef {{configured: boolean, required: boolean, authenticated: boolean, via: 'token' | 'session' | null}} AuthStatus */

const TOKEN_STORAGE_KEY = 'indexerToken';
const AUTH_EVENT_KEY = 'rollcall-auth-event';

export const VAULT_EVENT_KEY = 'rollcall-vault-event';

/** @param {'locked' | 'unlocked'} state */
export function broadcastVaultState(state) {
  try {
    localStorage.setItem(VAULT_EVENT_KEY, `${state}:${Date.now()}-${Math.random()}`);
  } catch {
    // Albums also recheck the session when the tab becomes visible.
  }
}

function notifyAuthLost() {
  window.dispatchEvent(new Event('rollcall-auth-lost'));
  try {
    localStorage.setItem(AUTH_EVENT_KEY, `${Date.now()}-${Math.random()}`);
  } catch {
    // Other tabs will recheck when they become visible.
  }
}

// Announces that media was added, deleted or downloaded so the sidebar and any
// mounted views refresh. `source` lets the announcing page recognize its own
// event and skip reloading what it has already updated.
/** @param {symbol} [source] */
export function notifyMediaChanged(source) {
  window.dispatchEvent(new CustomEvent('rollcall-media-changed', { detail: { source } }));
}

/**
 * @param {Event | null | undefined} event
 * @param {symbol} source
 */
export function isOwnMediaChange(event, source) {
  const change = /** @type {CustomEvent<{source?: symbol}> | null | undefined} */ (event);
  return change?.detail?.source === source;
}

/** @param {string} name */
function cookieValue(name) {
  const prefix = `${name}=`;
  const pair = document.cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  if (!pair) return '';
  try {
    return decodeURIComponent(pair.slice(prefix.length));
  } catch {
    return '';
  }
}

export function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

/** @param {string} token */
export function setStoredToken(token) {
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // The same-origin cookie still lets media thumbnails authenticate.
  }
  document.cookie = `indexer_token=${encodeURIComponent(token)}; path=/; SameSite=Strict`;
}

export function clearStoredToken({ silent = false } = {}) {
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Clear the media cookie even when storage is unavailable.
  }
  document.cookie = 'indexer_token=; path=/; SameSite=Strict; Max-Age=0';
  if (!silent) notifyAuthLost();
}

export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * @param {Response} response
 * @returns {Promise<unknown>}
 */
async function readResponse(response) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    // Some successful endpoints have no JSON body.
  }
  if (!response.ok) {
    const errorBody = /** @type {{error?: string} | null} */ (body);
    throw new ApiError(errorBody?.error || `HTTP ${response.status}`, response.status);
  }
  return body;
}

/** @returns {Promise<AuthStatus>} */
export async function getAuthStatus() {
  const token = getStoredToken();
  const response = await fetch('/api/auth/status', {
    credentials: 'same-origin',
    headers: token ? { 'X-Indexer-Token': token } : {},
  });
  const status = /** @type {AuthStatus} */ (await readResponse(response));
  if (status.configured && token) {
    clearStoredToken({ silent: true });
    return getAuthStatus();
  }
  return status;
}

/**
 * Callers can supply a response contract. The default preserves existing untyped calls.
 * @template [T=any]
 * @param {RequestInfo | URL} url
 * @param {RequestInit} [options]
 * @returns {Promise<T>}
 */
export async function requestJson(url, options = {}) {
  const headers = new Headers(options.headers || {});
  const token = getStoredToken();
  if (token) headers.set('X-Indexer-Token', token);
  const method = (options.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrf = cookieValue('rollcall_csrf');
    if (csrf) headers.set('X-Rollcall-CSRF', csrf);
  }
  const response = await fetch(url, {
    ...options,
    method,
    headers,
    credentials: 'same-origin',
  });
  if (response.status === 401) notifyAuthLost();
  const body = await readResponse(response);
  if (method === 'DELETE') announceTrashed(body);
  return /** @type {T} */ (body);
}

/**
 * Unlocks the Vault for this session and tells the other tabs.
 * @param {string} password
 */
export async function unlockVault(password) {
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': 'application/json' };
  const token = getStoredToken();
  if (token) headers['X-Indexer-Token'] = token;
  const csrf = cookieValue('rollcall_csrf');
  if (csrf) headers['X-Rollcall-CSRF'] = csrf;
  // Not requestJson(): a wrong Vault password is a 401 too, which there means
  // that the sign-in is over.
  const response = await fetch('/api/vault/unlock', {
    method: 'POST',
    headers,
    body: JSON.stringify({ password }),
    credentials: 'same-origin',
  });
  await readResponse(response);
  broadcastVaultState('unlocked');
}

/**
 * Whether the server refused a request because the Vault is locked.
 * @param {unknown} error
 */
export function isVaultLocked(error) {
  return error instanceof ApiError && error.status === 403 && /\bvault\b/i.test(error.message);
}

// Vault files a page deleted went to the trash. The layout says so and links
// there (TrashNotice.svelte), so no page has to.
/** @param {unknown} body */
function announceTrashed(body) {
  const { trashed = 0 } = /** @type {{trashed?: number}} */ (body || {});
  if (trashed) window.dispatchEvent(new CustomEvent('rollcall-vault-trashed', { detail: trashed }));
}

/**
 * @param {URLSearchParams | string} params
 * @returns {Promise<MediaListPage>}
 */
export function fetchMediaList(params) {
  return requestJson(`/api/media/media-list?${new URLSearchParams(params)}`);
}

/**
 * Every file the Slideshow can play, newest first.
 * @returns {Promise<{files: import('./slideshow.js').Slide[], vaultLocked: boolean}>}
 */
export function fetchSlideshow() {
  return requestJson('/api/media/slideshow');
}

/**
 * Captions for up to 20 files. Files in a locked Vault are left out.
 * @param {string[]} urls
 * @returns {Promise<{files: MediaFile[]}>}
 */
export function fetchMediaDetails(urls) {
  return requestJson(
    `/api/media/media-details?${new URLSearchParams(urls.map((url) => ['url', url]))}`,
  );
}

/**
 * One file's full record, for a page that only has its url. The media list
 * matches part of a name in any folder, hence the check on the url.
 * @param {string} url
 * @returns {Promise<MediaFile | null>} null when it is gone or in a locked Vault.
 */
export async function findMediaFile(url) {
  let search = url.split('/').pop() || url;
  try {
    search = decodeURIComponent(search);
  } catch {
    // Search for the name as given when it isn't valid percent-encoding.
  }
  const { files } = await fetchMediaList(new URLSearchParams({ search, limit: '200' }));
  return files.find((file) => file.url === url) || null;
}

/**
 * Splits a batch delete into the urls that were deleted and those that were
 * not. Per-file `results` decide. A response without them (a host app or proxy
 * that drops the body) counts as all deleted only when `deleted` covers every
 * url; otherwise nothing is confirmed and every url is reported as failed.
 * @param {string[]} urls
 * @param {Partial<BatchDeleteResult> | null | undefined} result
 * @returns {BatchDeleteOutcome}
 */
export function batchDeleteOutcome(urls, result) {
  if (Array.isArray(result?.results)) {
    const successful = new Set(result.results.filter((item) => item.ok).map((item) => item.url));
    return {
      deleted: urls.filter((url) => successful.has(url)),
      failed: urls.filter((url) => !successful.has(url)),
    };
  }
  return result?.deleted === urls.length
    ? { deleted: [...urls], failed: [] }
    : { deleted: [], failed: [...urls] };
}

/**
 * @param {string[]} urls
 * @returns {Promise<BatchDeleteOutcome>}
 */
export async function deleteMediaBatch(urls) {
  /** @type {Partial<BatchDeleteResult> | null} */
  const result = await requestJson('/api/media/batch', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls }),
  });
  return batchDeleteOutcome(urls, result);
}

/**
 * @param {string[]} urls
 * @param {boolean} add
 */
export async function moveVaultMedia(urls, add) {
  let total = 0;
  let skipped = 0;
  for (let offset = 0; offset < urls.length; offset += 200) {
    try {
      /** @type {{total: number, skipped?: unknown[], duplicates?: unknown[]}} */
      const result = await requestJson(`/api/media/vault/${add ? 'adopt' : 'release'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: urls.slice(offset, offset + 200) }),
      });
      total += result.total;
      skipped += (result.skipped?.length || 0) + (result.duplicates?.length || 0);
    } catch (error) {
      if (!total) throw error;
      return { total, skipped, error };
    }
  }
  return { total, skipped };
}

/** @param {string} password */
export async function passwordLogin(password) {
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
    credentials: 'same-origin',
  });
  return readResponse(response);
}

export async function passwordLogout() {
  const csrf = cookieValue('rollcall_csrf');
  const response = await fetch('/api/auth/logout', {
    method: 'POST',
    headers: csrf ? { 'X-Rollcall-CSRF': csrf } : {},
    credentials: 'same-origin',
  });
  const result = await readResponse(response);
  notifyAuthLost();
  return result;
}
