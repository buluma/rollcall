// Library hashtag quick-picks, count lines and Favorites source names
// (RC-83). Kept free of Svelte imports so the root test suite can load it.

/** @typedef {{tag: string, count?: number, generic?: boolean}} TagCount */

/** @param {unknown} value */
export function formatNumber(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return n.toLocaleString('en-US');
}

/** @param {number} n @param {string} one @param {string} many */
const plural = (n, one, many) => `${formatNumber(n)} ${n === 1 ? one : many}`;

/**
 * The tags offered as one-click filters: the most used ones that say
 * something about the media. Generic tags (#fyp, #foryou, #viral… marked by
 * /api/media/tags) are on almost everything, so they stay reachable through
 * the tag search but aren't offered here. A selected tag is always shown, so
 * it can be seen and turned off.
 * @param {TagCount[]} tags most used first
 * @param {string | null} selected
 * @param {number} [limit]
 */
export function quickPickTags(tags, selected, limit = 10) {
  const picks = tags.filter((item) => !item.generic).slice(0, limit);
  if (selected && !picks.some((item) => item.tag === selected)) {
    const chosen = tags.find((item) => item.tag === selected);
    if (chosen) picks.push(chosen);
  }
  return picks;
}

/**
 * "Showing 8,773 · 2,562 photos · 6,211 videos · 1,900 more in the Vault".
 * `elsewhere` is how many media matching the same filters sit on the other
 * side of the Vault, which is what made the old total and view counts
 * disagree.
 * @param {{total: number, typeCounts: {image?: number, video?: number}, elsewhere?: number, scope: 'library' | 'vault'}} counts
 */
export function viewSummary({ total, typeCounts, elsewhere = 0, scope }) {
  const parts = [
    `Showing ${formatNumber(total)}`,
    plural(typeCounts.image || 0, 'photo', 'photos'),
    plural(typeCounts.video || 0, 'video', 'videos'),
  ];
  if (elsewhere > 0)
    parts.push(`${formatNumber(elsewhere)} more in the ${scope === 'vault' ? 'Library' : 'Vault'}`);
  return parts.join(' · ');
}

/**
 * The face-coverage line under the Library filters.
 * @param {{total: number | null, indexed: number, detected: number}} counts
 */
export function coverageLine({ total, indexed, detected }) {
  const parts = [
    total === null ? `${formatNumber(indexed)} indexed` : `${formatNumber(total)} total`,
    `${formatNumber(detected)} with faces`,
    `${formatNumber(Math.max(0, indexed - detected))} without faces`,
  ];
  if (total !== null) parts.push(`${formatNumber(Math.max(0, total - indexed))} unscanned`);
  return `All media: ${parts.join(' · ')}`;
}

/**
 * Where a favorite came from, as people say it: TikTok, Uploaded, or the
 * site's domain.
 * @param {string | null | undefined} sourceUrl
 */
export function sourceLabel(sourceUrl) {
  if (!sourceUrl) return 'Uploaded';
  const match = String(sourceUrl).match(/^https?:\/\/([^/]+)/i);
  if (!match) return 'Other source';
  const host = match[1].toLowerCase().replace(/^www\./, '');
  return host === 'tiktok.com' || host.endsWith('.tiktok.com') ? 'TikTok' : host;
}
