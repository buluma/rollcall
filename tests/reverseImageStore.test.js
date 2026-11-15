'use strict';

const { describe, test, expect } = require('bun:test');
const { createReverseImageStore } = require('../lib/reverseImageStore');
const { search } = require('../lib/reverseImageSearch');

describe('authorized reverse image storage', () => {
  test('stores, replaces and revokes a source without affecting other records', () => {
    const data = new Map();
    const store = createReverseImageStore({
      set: (_namespace, value, key) => data.set(key, value),
      remove: (_namespace, key) => data.delete(key),
      listAll: () => [...data.values()],
    });
    const source = {
      authorized: true,
      sourceUrl: 'https://example.com/1',
      sha256: 'a'.repeat(64),
      dhash: '0'.repeat(16),
    };
    const other = { ...source, sourceUrl: 'https://example.com/2' };
    store.put(source);
    store.put(other);
    store.put({ ...source, context: { caption: 'updated' } });
    expect(store.list()).toHaveLength(2);
    expect(search(source, store.list())).toHaveLength(2);
    store.remove(source.sourceUrl);
    expect(search(source, store.list()).map((item) => item.sourceUrl)).toEqual([other.sourceUrl]);
    expect(() => store.put({ ...source, authorized: false })).toThrow('authorized');
    expect(() => store.put({ ...source, dhash: null })).toThrow('fingerprint');
  });
});
