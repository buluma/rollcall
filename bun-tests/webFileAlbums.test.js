/* global Headers, Response */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import {
  addedSummary,
  addToAlbum,
  coverUrl,
  createFileAlbum,
  deleteFileAlbum,
  getFileAlbum,
  listFileAlbums,
  removeFromAlbum,
  renameFileAlbum,
} from '../web/src/lib/file-albums.js';

// The client for albums of picked files (web/src/lib/file-albums.js, RC-196).
const originalFetch = globalThis.fetch;
let requests;
let answers;

beforeEach(() => {
  requests = [];
  answers = [];
  globalThis.document = { cookie: '' };
  globalThis.localStorage = { getItem: () => null };
  globalThis.fetch = mock(async (url, { method, body, headers }) => {
    requests.push({ url, method, body: body && JSON.parse(body) });
    if (body) expect(new Headers(headers).get('Content-Type')).toBe('application/json');
    const answer = answers.shift() ?? {};
    return new Response(JSON.stringify(answer), { status: answer.error ? 500 : 200 });
  });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete globalThis.document;
  delete globalThis.localStorage;
});

test('asks for, makes, renames and deletes albums', async () => {
  await listFileAlbums();
  await getFileAlbum('a/b');
  await createFileAlbum('Trip');
  await renameFileAlbum('a', 'Beach');
  await deleteFileAlbum('a');
  expect(requests).toEqual([
    { url: '/api/media/file-albums', method: 'GET' },
    { url: '/api/media/file-albums/a%2Fb', method: 'GET' },
    { url: '/api/media/file-albums', method: 'POST', body: { name: 'Trip' } },
    { url: '/api/media/file-albums/a', method: 'PATCH', body: { name: 'Beach' } },
    { url: '/api/media/file-albums/a', method: 'DELETE' },
  ]);
});

test('sends a large selection in parts and adds up the answers', async () => {
  const urls = Array.from({ length: 1201 }, (_, index) => `/media-files/${index}.jpg`);
  answers = [
    { added: 500, already: 0, missing: 0 },
    { added: 490, already: 7, missing: 3 },
    { added: 200, already: 1, missing: 0 },
  ];
  expect(await addToAlbum('a', urls)).toEqual({ added: 1190, already: 8, missing: 3 });
  expect(requests.map(({ body }) => body.urls.length)).toEqual([500, 500, 201]);
  expect(requests.flatMap(({ body }) => body.urls)).toEqual(urls);

  requests = [];
  answers = [{ removed: 500 }, { removed: 2 }];
  expect(await removeFromAlbum('a', urls.slice(0, 502))).toEqual({ removed: 502 });
  expect(requests[1]).toEqual({
    url: '/api/media/file-albums/a/files',
    method: 'DELETE',
    body: { urls: urls.slice(500, 502) },
  });
});

test('says what was done when a later part fails, and throws when the first does', async () => {
  const urls = Array.from({ length: 501 }, (_, index) => `/media-files/${index}.jpg`);
  answers = [{ added: 499, already: 1, missing: 0 }, { error: 'offline' }];
  const result = await addToAlbum('a', urls);
  expect(result).toMatchObject({ added: 499, already: 1, missing: 0 });
  expect(result.error.message).toBe('offline');
  answers = [{ error: 'offline' }];
  await expect(addToAlbum('a', urls)).rejects.toThrow('offline');
});

test.each([
  [{ added: 1, already: 0, missing: 0 }, 'Added 1 file to “Trip”.'],
  [{ added: 1200, already: 0, missing: 0 }, 'Added 1,200 files to “Trip”.'],
  [{ added: 2, already: 3, missing: 1 }, 'Added 2 files to “Trip” (3 already in it, 1 not found).'],
  [{ added: 0, already: 3, missing: 0 }, 'Nothing new for “Trip” (3 already in it).'],
])('says what came of %j', (result, text) => {
  expect(addedSummary(result, 'Trip')).toBe(text);
});

test('covers are thumbnails', () => {
  expect(coverUrl('/media-files/a%20b.mp4')).toBe('/api/media/thumb/a%20b.mp4?full=1');
});
