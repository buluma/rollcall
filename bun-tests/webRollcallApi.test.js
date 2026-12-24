/* global Headers, Response, Event, CustomEvent */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  ApiError,
  batchDeleteOutcome,
  clearStoredToken,
  deleteMediaBatch,
  fetchMediaList,
  findMediaFile,
  getAuthStatus,
  getStoredToken,
  isOwnMediaChange,
  moveVaultMedia,
  notifyMediaChanged,
  passwordLogin,
  passwordLogout,
  requestJson,
  setStoredToken,
} from '../web/src/lib/rollcall-api.js';

// The browser API client every SvelteKit page uses (web/src/lib/rollcall-api.js):
// auth headers, CSRF on writes, error mapping and the auth-lost signal.
const saved = {
  fetch: globalThis.fetch,
  window: globalThis.window,
  document: globalThis.document,
  localStorage: globalThis.localStorage,
};
let calls;
let replies;
let events;
let storage;

function storageStub() {
  const data = new Map();
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  calls = [];
  replies = [];
  events = [];
  storage = storageStub();
  globalThis.localStorage = storage;
  globalThis.document = { cookie: '' };
  globalThis.window = { dispatchEvent: (event) => events.push(event) };
  globalThis.fetch = mock(async (url, init = {}) => {
    calls.push({ url: String(url), init, headers: new Headers(init.headers) });
    const next = replies.shift();
    return typeof next === 'function' ? next() : next || json({ ok: true });
  });
});

afterEach(() => {
  Object.assign(globalThis, saved);
});

describe('requestJson', () => {
  test('sends the stored token, same-origin credentials, and returns the JSON body', async () => {
    storage.setItem('indexerToken', 'tok');
    replies.push(json({ files: [] }));
    await expect(requestJson('/api/x')).resolves.toEqual({ files: [] });
    expect(calls[0].headers.get('X-Indexer-Token')).toBe('tok');
    expect(calls[0].init.credentials).toBe('same-origin');
    expect(calls[0].init.method).toBe('GET');
  });

  test('adds the CSRF cookie to writes only', async () => {
    globalThis.document.cookie = 'other=1; rollcall_csrf=abc%2B1';
    await requestJson('/api/x');
    await requestJson('/api/x', { method: 'post' });
    expect(calls[0].headers.get('X-Rollcall-CSRF')).toBe(null);
    expect(calls[1].headers.get('X-Rollcall-CSRF')).toBe('abc+1');
    expect(calls[1].init.method).toBe('POST');
  });

  test('a malformed CSRF cookie is left out rather than throwing', async () => {
    globalThis.document.cookie = 'rollcall_csrf=%E0%A4%A';
    await requestJson('/api/x', { method: 'DELETE' });
    expect(calls[0].headers.get('X-Rollcall-CSRF')).toBe(null);
  });

  test('an error response throws ApiError with the server message, or the status', async () => {
    replies.push(json({ error: 'Vault locked' }, 403));
    replies.push(new Response('<html>', { status: 502 }));
    const locked = await requestJson('/api/x').catch((err) => err);
    expect(locked).toBeInstanceOf(ApiError);
    expect(locked).toMatchObject({ message: 'Vault locked', status: 403 });
    await expect(requestJson('/api/x')).rejects.toMatchObject({ message: 'HTTP 502', status: 502 });
  });

  test('a 401 signals lost auth to this tab and others', async () => {
    replies.push(json({ error: 'unauthorized' }, 401));
    await requestJson('/api/x').catch(() => {});
    expect(events.map((e) => e.type)).toEqual(['rollcall-auth-lost']);
    expect(storage.getItem('rollcall-auth-event')).toBeTruthy();
  });

  test('a success with no JSON body resolves to null', async () => {
    replies.push(new Response(null, { status: 204 }));
    await expect(requestJson('/api/x', { method: 'DELETE' })).resolves.toBe(null);
  });
});

describe('stored token', () => {
  test('set stores it and mirrors it into the media cookie; clear removes both', () => {
    setStoredToken('a b');
    expect(getStoredToken()).toBe('a b');
    expect(globalThis.document.cookie).toContain('indexer_token=a%20b');
    clearStoredToken();
    expect(getStoredToken()).toBe('');
    expect(globalThis.document.cookie).toContain('Max-Age=0');
    expect(events.map((e) => e.type)).toEqual(['rollcall-auth-lost']);
    clearStoredToken({ silent: true });
    expect(events).toHaveLength(1);
  });

  test('works without storage (private mode)', () => {
    globalThis.localStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(getStoredToken()).toBe('');
    setStoredToken('t');
    expect(globalThis.document.cookie).toContain('indexer_token=t');
    clearStoredToken();
    expect(events.map((e) => e.type)).toEqual(['rollcall-auth-lost']);
  });
});

describe('getAuthStatus', () => {
  test('a stored token is dropped once password auth is configured, then status is re-read', async () => {
    storage.setItem('indexerToken', 'old');
    replies.push(json({ configured: true, authenticated: false }));
    replies.push(json({ configured: true, authenticated: false, via: null }));
    const status = await getAuthStatus();
    expect(status.via).toBe(null);
    expect(calls[0].headers.get('X-Indexer-Token')).toBe('old');
    expect(calls[1].headers.get('X-Indexer-Token')).toBe(null);
    expect(getStoredToken()).toBe('');
    // Dropping it this way is silent: nothing was lost from the user's view.
    expect(events).toEqual([]);
  });

  test('token-only mode keeps the token', async () => {
    storage.setItem('indexerToken', 'tok');
    replies.push(json({ configured: false, authenticated: true, via: 'token' }));
    expect((await getAuthStatus()).via).toBe('token');
    expect(getStoredToken()).toBe('tok');
  });
});

describe('media helpers', () => {
  test('fetchMediaList encodes its params', async () => {
    await fetchMediaList({ search: 'a b', limit: '5' });
    expect(calls[0].url).toBe('/api/media/media-list?search=a+b&limit=5');
  });

  test('findMediaFile looks a file up by name and returns only that file', async () => {
    const file = { url: '/media-files/x/a%20b.mp4', type: 'video', vaultId: 'v1' };
    const page = { files: [{ url: '/media-files/y/a%20b.mp4', type: 'video' }, file] };
    replies.push(json(page), json(page));
    expect(await findMediaFile(file.url)).toEqual(file);
    expect(calls[0].url).toBe('/api/media/media-list?search=a+b.mp4&limit=200');
    expect(await findMediaFile('/media-files/z/a%20b.mp4')).toBeNull();
  });

  test('media-changed events carry their source', () => {
    const source = Symbol('page');
    const realWindow = globalThis.window;
    globalThis.window = { dispatchEvent: (event) => events.push(event) };
    notifyMediaChanged(source);
    expect(events[0]).toBeInstanceOf(CustomEvent);
    expect(isOwnMediaChange(events[0], source)).toBe(true);
    expect(isOwnMediaChange(events[0], Symbol('other'))).toBe(false);
    expect(isOwnMediaChange(new Event('x'), source)).toBe(false);
    globalThis.window = realWindow;
  });

  test('batchDeleteOutcome trusts per-file results, else only a full count', () => {
    const urls = ['/a', '/b'];
    expect(
      batchDeleteOutcome(urls, {
        results: [
          { url: '/a', ok: true },
          { url: '/b', ok: false },
        ],
      }),
    ).toEqual({
      deleted: ['/a'],
      failed: ['/b'],
    });
    expect(batchDeleteOutcome(urls, { deleted: 2 })).toEqual({ deleted: urls, failed: [] });
    expect(batchDeleteOutcome(urls, { deleted: 1 })).toEqual({ deleted: [], failed: urls });
    expect(batchDeleteOutcome(urls, null)).toEqual({ deleted: [], failed: urls });
  });

  test('deleteMediaBatch sends the urls and reports the outcome', async () => {
    replies.push(json({ results: [{ url: '/a', ok: true }] }));
    await expect(deleteMediaBatch(['/a'])).resolves.toEqual({ deleted: ['/a'], failed: [] });
    expect(calls[0].init.method).toBe('DELETE');
    expect(JSON.parse(calls[0].init.body)).toEqual({ urls: ['/a'] });
  });

  test('moveVaultMedia sends batches of 200 and totals them', async () => {
    const urls = Array.from({ length: 450 }, (_, i) => `/m${i}`);
    replies.push(
      json({ total: 200, skipped: ['x'] }),
      json({ total: 200, duplicates: ['y'] }),
      json({ total: 50 }),
    );
    await expect(moveVaultMedia(urls, true)).resolves.toEqual({ total: 450, skipped: 2 });
    expect(calls.map((c) => c.url)).toEqual(Array(3).fill('/api/media/vault/adopt'));
    expect(calls.map((c) => JSON.parse(c.init.body).urls.length)).toEqual([200, 200, 50]);
  });

  test('moveVaultMedia reports partial progress, and throws when nothing moved', async () => {
    const urls = Array.from({ length: 250 }, (_, i) => `/m${i}`);
    replies.push(json({ total: 200 }), json({ error: 'boom' }, 500));
    const partial = await moveVaultMedia(urls, false);
    expect(partial.total).toBe(200);
    expect(partial.error).toBeInstanceOf(ApiError);
    expect(calls[0].url).toBe('/api/media/vault/release');

    replies.push(json({ error: 'Vault locked' }, 403));
    await expect(moveVaultMedia(['/x'], true)).rejects.toMatchObject({ status: 403 });
  });
});

describe('password auth', () => {
  test('login posts the password; logout sends CSRF and signals lost auth', async () => {
    replies.push(json({ ok: true }));
    await passwordLogin('secret');
    expect(JSON.parse(calls[0].init.body)).toEqual({ password: 'secret' });

    globalThis.document.cookie = 'rollcall_csrf=c1';
    replies.push(json({ ok: true }));
    await passwordLogout();
    expect(calls[1].headers.get('X-Rollcall-CSRF')).toBe('c1');
    expect(events.map((e) => e.type)).toEqual(['rollcall-auth-lost']);
  });

  test('a wrong password is an ApiError', async () => {
    replies.push(json({ error: 'Invalid password' }, 401));
    await expect(passwordLogin('nope')).rejects.toMatchObject({ message: 'Invalid password' });
  });
});
