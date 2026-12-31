import { describe, expect, test } from 'bun:test';
import { localDay, urlsBetween, withUrls } from '../web/src/lib/media-selection.js';

const files = ['a', 'b', 'c', 'd'].map((url) => ({ url }));

describe('media selection', () => {
  test('names the local day like the server does', () => {
    expect(localDay(new Date(2025, 2, 1, 23, 59).getTime() / 1000)).toBe('2025-3-1');
    for (const value of [undefined, null, 0, -5, 'soon']) expect(localDay(value)).toBeNull();
  });

  test('covers a range in either direction', () => {
    expect(urlsBetween(files, 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(urlsBetween(files, 'd', 'b')).toEqual(['b', 'c', 'd']);
    expect(urlsBetween(files, 'c', 'c')).toEqual(['c']);
    expect(urlsBetween(files, 'gone', 'b')).toEqual([]);
  });

  test('adds and takes out urls without repeating any', () => {
    expect(withUrls(['a', 'b'], ['b', 'c'], true)).toEqual(['a', 'b', 'c']);
    expect(withUrls(['a', 'b', 'c'], ['b', 'd'], false)).toEqual(['a', 'c']);
  });
});
