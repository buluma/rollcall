import { expect, test } from 'bun:test';
import { hasSize, sizePreset, sortBySize } from '../web/src/lib/file-size.js';
import { savedSizes } from '../web/src/lib/search-filters.js';

const MB = 1024 * 1024;
const file = (url, size, post = url) => ({ url, size, post });
const urls = (files) => files.map(({ url }) => url).join(' ');

test('a size filter has the edges Search has, and leaves out unknown sizes', () => {
  const files = [
    file('tiny', 10),
    file('nine', 9.9 * MB),
    file('ten', 10 * MB),
    file('big', 200 * MB),
    file('unknown', undefined),
  ];
  const kept = (label) => urls(files.filter((item) => hasSize(item, sizePreset(label))));
  expect(kept('Any size')).toBe('tiny nine ten big unknown');
  expect(kept('Below 1 MB')).toBe('tiny');
  expect(kept('Below 10 MB')).toBe('tiny nine');
  expect(kept('Above 10 MB')).toBe('ten big');
  expect(kept('Above 100 MB')).toBe('big');
  // A saved choice that no longer exists filters nothing.
  expect(sizePreset('Above 7 MB').label).toBe('Any size');
  expect(sizePreset(undefined).label).toBe('Any size');
});

test('sorts files by size, unknown ones last, and equal ones as they were', () => {
  const files = [
    file('unknown', undefined),
    file('b', 5),
    file('empty', 0),
    file('c', 9),
    file('a', 5),
  ];
  const own = ({ url }) => url;
  expect(urls(sortBySize(files, 'size-desc', own))).toBe('c b a empty unknown');
  expect(urls(sortBySize(files, 'size-asc', own))).toBe('empty b a c unknown');
  expect(urls(files)).toBe('unknown b empty c a');
});

test('sorts posts by the size of all their files, which stay together in their order', () => {
  const files = [
    file('single', 8),
    file('set1', 3, 'set'),
    file('lost', undefined, 'lost'),
    file('set2', undefined, 'set'),
    file('small', 1),
    file('set3', 7, 'set'),
  ];
  const post = (item) => item.post;
  expect(urls(sortBySize(files, 'size-desc', post))).toBe('set1 set2 set3 single small lost');
  expect(urls(sortBySize(files, 'size-asc', post))).toBe('small single set1 set2 set3 lost');
});

test('reads saved sizes, turning a range the right way round and dropping what is no size', () => {
  expect(savedSizes({ minMb: 5, maxMb: 20 })).toEqual({ minMb: 5, maxMb: 20 });
  expect(savedSizes({ minMb: 20, maxMb: 5 })).toEqual({ minMb: 5, maxMb: 20 });
  expect(savedSizes({ minMb: 0 })).toEqual({ minMb: 0, maxMb: null });
  expect(savedSizes({ minMb: '5', maxMb: -1 })).toEqual({ minMb: null, maxMb: null });
  expect(savedSizes({ minMb: NaN, maxMb: Infinity })).toEqual({ minMb: null, maxMb: null });
});
