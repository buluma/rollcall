// @ts-nocheck

const TOKEN_STORAGE_KEY = 'indexerToken';
const AUTH_EVENT_KEY = 'rollcall-auth-event';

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
export function notifyMediaChanged(source) {
  window.dispatchEvent(new CustomEvent('rollcall-media-changed', { detail: { source } }));
}

export function isOwnMediaChange(event, source) {
  return event?.detail?.source === source;
}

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
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function readResponse(response) {
  let body = null;
  try {
    body = await response.json();
  } catch {
    // Some successful endpoints have no JSON body.
  }
  if (!response.ok) {
    throw new ApiError(body?.error || `HTTP ${response.status}`, response.status);
  }
  return body;
}

export async function getAuthStatus() {
  const token = getStoredToken();
  const response = await fetch('/api/auth/status', {
    credentials: 'same-origin',
    headers: token ? { 'X-Indexer-Token': token } : {},
  });
  const status = await readResponse(response);
  if (status.configured && token) {
    clearStoredToken({ silent: true });
    return getAuthStatus();
  }
  return status;
}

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
  return readResponse(response);
}

export async function moveVaultMedia(urls, add) {
  let total = 0;
  let skipped = 0;
  for (let offset = 0; offset < urls.length; offset += 200) {
    try {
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
