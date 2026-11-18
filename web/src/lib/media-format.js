// Formatting for a media file's captured TikTok metadata (author, stats,
// caption, hashtags, date), ported from public/common.js so cards, the
// Slideshow and the media viewer render it exactly as the legacy pages did.
// Every field is optional: files downloaded before metadata capture, or
// added by hand, render nothing rather than empty gaps.

/** @param {unknown} n */
export function formatCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (n < 1000) return String(n);
  if (n < 1000000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}K`;
  return `${(n / 1000000).toFixed(n < 10000000 ? 1 : 0)}M`;
}

/** @param {unknown} unixSeconds */
export function formatDate(unixSeconds) {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds)) return null;
  try {
    return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return null;
  }
}

// \p{L}\p{N}_ rather than \w, so accented and non-Latin hashtags (#café,
// #東京) come back intact.
/** @param {string | null | undefined} description */
export function extractHashtags(description) {
  if (!description) return [];
  return Array.from(new Set(description.match(/#[\p{L}\p{N}_]+/gu) || []));
}

// Hashtags render as chips, so the visible caption drops them rather than
// printing each tag twice; callers keep the original text as a tooltip.
/** @param {string | null | undefined} description */
export function captionText(description) {
  return (description || '')
    .replace(/#[\p{L}\p{N}_]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @param {{ likes?: unknown, comments?: unknown, shares?: unknown, plays?: unknown } | null | undefined} stats
 * @returns {[string, string][]}
 */
export function statEntries(stats) {
  if (!stats) return [];
  return [
    ['❤', stats.likes],
    ['💬', stats.comments],
    ['🔁', stats.shares],
    ['▶', stats.plays],
  ]
    .map(([icon, n]) => /** @type {[string, string | null]} */ ([String(icon), formatCount(n)]))
    .filter(/** @returns {entry is [string, string]} */ (entry) => entry[1] !== null);
}

/** @param {any} file */
export function hasMediaMeta(file) {
  return Boolean(
    (file?.author && (file.author.name || file.author.handle)) ||
    statEntries(file?.stats).length ||
    captionText(file?.description) ||
    extractHashtags(file?.description).length ||
    formatDate(file?.createdAt),
  );
}
