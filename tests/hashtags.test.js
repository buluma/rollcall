'use strict';

const { canonicalTag, collectTagCounts, hasTag } = require('../lib/hashtags');

describe('canonicalTag', () => {
  test.each([
    ['#fyppppppppppppppp', '#fyp'],
    ['#fyyyyyyyyyy', '#fy'],
    ['#fypシ', '#fyp'],
    ['#fyppppシ', '#fyp'],
    ['#OOTD', '#OOTD'],
    ['#goviral', '#goviral'],
    ['#café', '#café'],
    ['#東京', '#東京'],
    ['#2024', '#2024'],
  ])('%s -> %s', (tag, expected) => {
    expect(canonicalTag(tag)).toBe(expected);
  });
});

describe('collectTagCounts', () => {
  test('merges variants and counts each file once', () => {
    const tags = collectTagCounts([
      { url: '/a', description: '#fyp' },
      { url: '/b', description: '#fyppppp #fypシ' },
      { url: '/c', description: '#OOTD' },
    ]);
    expect(tags).toEqual([
      { tag: '#fyp', count: 2, generic: true },
      { tag: '#OOTD', count: 1, generic: false },
    ]);
  });

  test('covers are the first file seen per tag, only when asked', () => {
    const files = [
      { url: '/new', description: '#beach' },
      { url: '/old', description: '#beach #sun' },
    ];
    expect(collectTagCounts(files, { covers: true })).toEqual([
      { tag: '#beach', count: 2, generic: false, coverUrl: '/new' },
      { tag: '#sun', count: 1, generic: false, coverUrl: '/old' },
    ]);
  });

  test('flags generic tags case-insensitively', () => {
    const tags = collectTagCounts([{ url: '/a', description: '#ForYou #Viral #trending #CapCut' }]);
    expect(tags.every((t) => t.generic)).toBe(true);
  });
});

describe('hasTag', () => {
  test('matches any variant of the requested tag', () => {
    expect(hasTag('#fyppppp day', '#fyp')).toBe(true);
    expect(hasTag('#fypシ', '#fyppp')).toBe(true);
    expect(hasTag('#fy', '#fyp')).toBe(false);
    expect(hasTag('#Beach', '#beach')).toBe(false);
  });
});
