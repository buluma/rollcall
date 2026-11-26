'use strict';

// Every page that bulk-deletes media (Library, person, Duplicates) reads the
// DELETE /api/media/batch response through batchDeleteOutcome() in
// web/src/lib/rollcall-api.js, so the same response means the same thing on
// every page.

const path = require('path');

const MODULE_PATH = path.join(__dirname, '..', 'web', 'src', 'lib', 'rollcall-api.js');
const urls = ['/media-files/a.jpg', '/media-files/b.jpg', '/media-files/c.jpg'];

describe('web batchDeleteOutcome', () => {
  let batchDeleteOutcome;

  beforeAll(async () => {
    ({ batchDeleteOutcome } = await import(MODULE_PATH));
  });

  test('per-file results decide which files were deleted', () => {
    const result = {
      ok: true,
      deleted: 1,
      total: 3,
      results: [
        { url: urls[0], ok: true, rel: 'a.jpg' },
        { url: urls[1], ok: false, error: 'unlink failed', status: 500 },
      ],
    };
    // c.jpg has no result entry, so it was not confirmed deleted.
    expect(batchDeleteOutcome(urls, result)).toEqual({
      deleted: [urls[0]],
      failed: [urls[1], urls[2]],
    });
  });

  test('without per-file results, a count covering every file means all deleted', () => {
    expect(batchDeleteOutcome(urls, { ok: true, deleted: 3 })).toEqual({
      deleted: urls,
      failed: [],
    });
  });

  test('a missing or partial count without per-file results means none confirmed', () => {
    for (const result of [{ ok: true, deleted: 2 }, null, undefined, {}]) {
      expect(batchDeleteOutcome(urls, result)).toEqual({ deleted: [], failed: urls });
    }
  });
});
