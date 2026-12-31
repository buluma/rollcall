'use strict';

// Pure formatters behind the SvelteKit media metadata (web/src/lib/
// media-format.js), ported from public/common.js. They must render exactly
// what the legacy cards did, so the expectations mirror those helpers.

const path = require('path');

const MODULE_PATH = path.join(__dirname, '..', 'web', 'src', 'lib', 'media-format.js');

describe('web media-format', () => {
  let format;

  beforeAll(async () => {
    format = await import(MODULE_PATH);
  });

  test('formatCount abbreviates like the legacy cards', () => {
    expect(format.formatCount(999)).toBe('999');
    expect(format.formatCount(1500)).toBe('1.5K');
    expect(format.formatCount(25000)).toBe('25K');
    expect(format.formatCount(1200000)).toBe('1.2M');
    expect(format.formatCount(45000000)).toBe('45M');
    expect(format.formatCount(undefined)).toBe(null);
    expect(format.formatCount(Number.NaN)).toBe(null);
  });

  test('formatTimestamp writes seconds as m:ss for a jump-to-match link', () => {
    expect(format.formatTimestamp(4)).toBe('0:04');
    expect(format.formatTimestamp(65.7)).toBe('1:05');
    expect(format.formatTimestamp(0)).toBe('0:00');
    expect(format.formatTimestamp(null)).toBe(null);
    expect(format.formatTimestamp(-1)).toBe(null);
    expect(format.formatTimestamp(Number.NaN)).toBe(null);
  });

  test('formatDate takes unix seconds and ignores anything else', () => {
    expect(format.formatDate(1735689600)).toBe(
      new Date(1735689600 * 1000).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }),
    );
    expect(format.formatDate('2025-01-01')).toBe(null);
    expect(format.formatDate(null)).toBe(null);
  });

  test('extractHashtags keeps Unicode tags and drops repeats', () => {
    expect(format.extractHashtags('Walk #beach #café #東京 #beach')).toEqual([
      '#beach',
      '#café',
      '#東京',
    ]);
    expect(format.extractHashtags('')).toEqual([]);
    expect(format.extractHashtags(undefined)).toEqual([]);
  });

  test('captionText removes hashtags shown as chips', () => {
    expect(format.captionText('Sunset  walk #beach #café ')).toBe('Sunset walk');
    expect(format.captionText('#only #tags')).toBe('');
    expect(format.captionText(undefined)).toBe('');
  });

  test('statEntries lists the known stats with values', () => {
    expect(format.statEntries({ likes: 1500, comments: 3, shares: null })).toEqual([
      ['❤', '1.5K'],
      ['💬', '3'],
    ]);
    expect(format.statEntries(undefined)).toEqual([]);
  });

  test('hasMediaMeta is true only when something would render', () => {
    expect(format.hasMediaMeta({ url: '/media-files/a.jpg' })).toBe(false);
    expect(format.hasMediaMeta({ author: { handle: '@a' } })).toBe(true);
    expect(format.hasMediaMeta({ stats: { plays: 5 } })).toBe(true);
    expect(format.hasMediaMeta({ description: '#tag' })).toBe(true);
    expect(format.hasMediaMeta({ createdAt: 1735689600 })).toBe(true);
    expect(format.hasMediaMeta({ author: {}, stats: {}, description: '  ' })).toBe(false);
  });

  // Reverse-search matches carry postedAt as unix seconds (library files) or
  // a YYYY-MM-DD string (authorized sources entered by hand).
  test('matchContext splits caption and hashtags and formats either kind of date', () => {
    const expected = (y, m, d) =>
      new Date(y, m - 1, d).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });

    expect(
      format.matchContext({ caption: 'Lake day #nairobi #weekend', postedAt: 1735689600 }),
    ).toEqual({
      caption: 'Lake day',
      hashtags: ['#nairobi', '#weekend'],
      date: format.formatDate(1735689600),
    });
    expect(format.matchContext({ caption: '', postedAt: '2025-03-07' })).toEqual({
      caption: '',
      hashtags: [],
      date: expected(2025, 3, 7),
    });
  });

  test('matchContext never prints a raw or invalid date', () => {
    for (const postedAt of [null, undefined, 'yesterday', '2025-13-40', Number.NaN, {}]) {
      expect(format.matchContext({ caption: 'x', postedAt }).date).toBe(null);
    }
    expect(format.matchContext(undefined)).toEqual({ caption: '', hashtags: [], date: null });
  });

  test('cardPicture asks for the picture of a media url and leaves others alone', () => {
    expect(format.cardPicture('/media-files/a/b%3F%20c.mp4')).toBe(
      '/api/media/thumb/a/b%3F%20c.mp4?card=1',
    );
    expect(format.cardPicture('/other/a.jpg')).toBe('/other/a.jpg');
  });
});
