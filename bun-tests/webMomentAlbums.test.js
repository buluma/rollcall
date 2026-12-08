/* global Headers, Response */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  addMoment,
  createMomentAlbum,
  deleteMomentAlbum,
  formatClock,
  getMomentAlbum,
  initialRange,
  listMomentAlbums,
  momentThumbUrl,
  removeMoment,
  renameMomentAlbum,
  reorderMoments,
  updateMoment,
} from '../web/src/lib/moment-albums.js';

// Moment Albums client (web/src/lib/moment-albums.js, RC-76).
describe('moment-albums', () => {
  test('initialRange starts at the playhead and runs five seconds, within the clip', () => {
    expect(initialRange(12.34, 60)).toEqual({ start: 12.3, end: 17.3 });
    expect(initialRange(58, 60)).toEqual({ start: 58, end: 60 });
    // Unknown duration (still loading): five seconds from the playhead.
    expect(initialRange(3, Number.NaN)).toEqual({ start: 3, end: 8 });
    // At the very end there is no room after the playhead, so take the last five seconds.
    expect(initialRange(60, 60)).toEqual({ start: 55, end: 60 });
    expect(initialRange(Number.NaN, 2)).toEqual({ start: 0, end: 2 });
  });

  test("momentThumbUrl asks for the frame at the moment's start", () => {
    expect(momentThumbUrl('/media-files/a%20b.mp4', 12.5)).toBe(
      '/api/media/thumb/a%20b.mp4?full=1&frame=12.5',
    );
  });

  test('formatClock shows m:ss, with tenths only when there are any', () => {
    expect(formatClock(4)).toBe('0:04');
    expect(formatClock(75.5)).toBe('1:15.5');
    expect(formatClock(12.04)).toBe('0:12');
    expect(formatClock(-1)).toBe('');
  });

  describe('API calls', () => {
    const savedFetch = globalThis.fetch;
    const savedDocument = globalThis.document;
    let calls;

    beforeEach(() => {
      calls = [];
      globalThis.document = { cookie: 'rollcall_csrf=token123' };
      globalThis.fetch = mock(async (url, init) => {
        calls.push({
          url,
          method: init.method,
          body: init.body ? JSON.parse(init.body) : undefined,
          csrf: new Headers(init.headers).get('X-Rollcall-CSRF'),
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
    });
    afterEach(() => {
      globalThis.fetch = savedFetch;
      globalThis.document = savedDocument;
    });

    test('each call hits its route with the right method and body', async () => {
      await listMomentAlbums();
      await createMomentAlbum('Steps');
      await getMomentAlbum('a/1');
      await renameMomentAlbum('a1', 'New');
      await deleteMomentAlbum('a1');
      await addMoment('a1', { mediaUrl: '/media-files/x.mp4', start: 1, end: 2, title: 'T' });
      await updateMoment('a1', 'e1', { end: 3 });
      await removeMoment('a1', 'e1');
      await reorderMoments('a1', ['e2', 'e1']);

      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        'GET /api/media/moment-albums',
        'POST /api/media/moment-albums',
        'GET /api/media/moment-albums/a%2F1',
        'PATCH /api/media/moment-albums/a1',
        'DELETE /api/media/moment-albums/a1',
        'POST /api/media/moment-albums/a1/entries',
        'PATCH /api/media/moment-albums/a1/entries/e1',
        'DELETE /api/media/moment-albums/a1/entries/e1',
        'PUT /api/media/moment-albums/a1/order',
      ]);
      expect(calls[1].body).toEqual({ name: 'Steps' });
      expect(calls[5].body).toEqual({
        mediaUrl: '/media-files/x.mp4',
        start: 1,
        end: 2,
        title: 'T',
      });
      expect(calls[8].body).toEqual({ entryIds: ['e2', 'e1'] });
      // Writes carry the CSRF token, like every other state-changing request.
      expect(calls[1].csrf).toBe('token123');
    });
  });
});
