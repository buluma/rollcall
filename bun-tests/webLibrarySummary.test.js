import { describe, expect, test } from 'bun:test';
import {
  coverageLine,
  formatNumber,
  quickPickTags,
  sourceLabel,
  viewSummary,
} from '../web/src/lib/library-summary.js';

// Library hashtag quick-picks, count lines and Favorites source names (RC-83).
describe('library-summary', () => {
  const tag = (name, count, generic = false) => ({ tag: name, count, generic });

  test('quick-picks skip generic tags like #fyp and keep the most used specific ones', () => {
    const tags = [
      tag('#fyp', 1987, true),
      tag('#kenyantiktok', 598),
      tag('#foryou', 361, true),
      tag('#nairobi', 40),
    ];
    expect(quickPickTags(tags, null, 10).map((t) => t.tag)).toEqual(['#kenyantiktok', '#nairobi']);
  });

  test('quick-picks stop at the limit, but always include the selected tag, even a generic one', () => {
    const tags = Array.from({ length: 15 }, (_, i) => tag(`#t${i}`, 100 - i));
    tags.push(tag('#fyp', 5000, true));
    const picks = quickPickTags(tags, '#fyp', 10);
    expect(picks).toHaveLength(11);
    expect(picks.at(-1).tag).toBe('#fyp');
    expect(quickPickTags(tags, '#t2', 10)).toHaveLength(10);
  });

  test('numbers get thousands separators', () => {
    expect(formatNumber(10673)).toBe('10,673');
    expect(formatNumber(7)).toBe('7');
    expect(formatNumber(undefined)).toBe('0');
  });

  test('the view summary says how many match here, by type, and how many more are in the Vault', () => {
    expect(
      viewSummary({
        total: 8773,
        typeCounts: { image: 2562, video: 6211 },
        elsewhere: 1900,
        scope: 'library',
      }),
    ).toBe('Showing 8,773 · 2,562 photos · 6,211 videos · 1,900 more in the Vault');
    expect(
      viewSummary({ total: 1, typeCounts: { image: 1, video: 0 }, elsewhere: 0, scope: 'library' }),
    ).toBe('Showing 1 · 1 photo · 0 videos');
    expect(
      viewSummary({ total: 5, typeCounts: { image: 0, video: 5 }, elsewhere: 3, scope: 'vault' }),
    ).toBe('Showing 5 · 0 photos · 5 videos · 3 more in the Library');
  });

  test('the coverage line is formatted and names unscanned media only when the total is known', () => {
    expect(coverageLine({ total: 10673, indexed: 10660, detected: 8021 })).toBe(
      'All media: 10,673 total · 8,021 with faces · 2,639 without faces · 13 unscanned',
    );
    expect(coverageLine({ total: null, indexed: 5, detected: 2 })).toBe(
      'All media: 5 indexed · 2 with faces · 3 without faces',
    );
  });

  test('sources read as people say them', () => {
    expect(sourceLabel('https://www.tiktok.com/@a/video/1')).toBe('TikTok');
    expect(sourceLabel('https://vm.tiktok.com/x')).toBe('TikTok');
    expect(sourceLabel('https://www.instagram.com/p/1')).toBe('instagram.com');
    expect(sourceLabel(null)).toBe('Uploaded');
    expect(sourceLabel('not a url')).toBe('Other source');
  });
});
