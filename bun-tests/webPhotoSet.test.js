/* global Response */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { ApiError } from '../web/src/lib/rollcall-api.js';
import {
  discardPhotoSet,
  listPhotoSets,
  getPhotoSet,
  photoCount,
  photoSetErrorText,
  photoSetName,
  photoSetStatusText,
  photoSetThumb,
  savedText,
  savePhotoSet,
  startPhotoSet,
  trashVideoId,
  trashVideoUrl,
} from '../web/src/lib/photo-set.js';

// Photo set client (web/src/lib/photo-set.js).
describe('photo-set', () => {
  let saved;
  const calls = [];

  beforeEach(() => {
    saved = {
      fetch: globalThis.fetch,
      document: globalThis.document,
      localStorage: globalThis.localStorage,
    };
    globalThis.document = { cookie: '' };
    globalThis.localStorage = { getItem: () => null };
    calls.length = 0;
    globalThis.fetch = mock(async (url, { method, body }) => {
      calls.push([method, url, body ? JSON.parse(body) : undefined]);
      return Response.json({ set: null });
    });
  });
  afterEach(() => {
    Object.assign(globalThis, saved);
  });

  test('each action calls its endpoint', async () => {
    await getPhotoSet('/media-files/a%20b.mp4');
    await startPhotoSet('/media-files/a%20b.mp4');
    await savePhotoSet('set/1', [0, 2]);
    await discardPhotoSet('set/1');
    await listPhotoSets();

    expect(calls).toEqual([
      ['GET', '/api/media/photo-sets?url=%2Fmedia-files%2Fa%2520b.mp4', undefined],
      ['POST', '/api/media/photo-sets', { url: '/media-files/a%20b.mp4' }],
      ['POST', '/api/media/photo-sets/set%2F1/save', { photos: [0, 2] }],
      ['DELETE', '/api/media/photo-sets/set%2F1', undefined],
      ['GET', '/api/media/photo-sets/current', undefined],
    ]);
  });

  test('says how many photos were saved, and where', () => {
    expect(photoCount(1)).toBe('1 photo');
    expect(savedText({ saved: [{}, {}], vaulted: false })).toBe('Saved 2 photos to the Library.');
    expect(savedText({ saved: [{}], vaulted: true })).toBe('Saved 1 photo to the Vault.');
  });

  test('sums up a set for the sidebar and its video', () => {
    const set = { state: 'running', done: 0, total: 0, photoCount: 0 };
    expect(photoSetStatusText(set)).toBe('Starting photo set…');
    expect(photoSetStatusText({ ...set, state: 'queued' })).toBe('Photo set queued');
    expect(photoSetStatusText({ ...set, done: 1, total: 3 })).toBe('Photo set 33%');
    expect(photoSetStatusText({ ...set, state: 'ready', photoCount: 1 })).toBe('1 photo to review');
    expect(photoSetStatusText({ ...set, state: 'ready' })).toBe('No clear photos found');
    expect(photoSetStatusText({ ...set, state: 'failed' })).toBe('Photo set failed');
  });

  test('names and pictures the video, also one in the Vault trash', () => {
    const inLibrary = { url: '/media-files/clips/a%20b.mp4' };
    expect(photoSetName(inLibrary)).toBe('a b.mp4');
    expect(photoSetThumb(inLibrary.url)).toBe('/api/media/thumb/clips/a%20b.mp4');
    expect(trashVideoId(inLibrary.url)).toBe(null);
    expect(photoSetName({ url: '/media-files/100%.mp4' })).toBe('100%.mp4');

    const url = trashVideoUrl('vault_1');
    expect(url).toBe('/api/media/vault/trash/vault_1');
    expect(trashVideoId(url)).toBe('vault_1');
    expect(photoSetThumb(url)).toBe('/api/media/vault/trash/vault_1/thumb');
    expect(photoSetName({ url, name: 'gone.mp4' })).toBe('gone.mp4');
  });

  test('explains a locked Vault and passes other errors through', () => {
    expect(photoSetErrorText(new ApiError('Vault locked', 403))).toContain('Unlock the Vault');
    expect(photoSetErrorText(new Error('Another photo set is being made.'))).toBe(
      'Another photo set is being made.',
    );
  });
});
