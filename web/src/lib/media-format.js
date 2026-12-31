// Formatting for a media file's captured TikTok metadata (author, stats,
// caption, hashtags, date), ported from public/common.js so cards, the
// Slideshow and the media viewer render it exactly as the legacy pages did.
// Every field is optional: files downloaded before metadata capture, or
// added by hand, render nothing rather than empty gaps.

/**
 * A card's picture: the whole frame, or the square thumbnail until that is made.
 * @param {string} url
 */
export function cardPicture(url) {
  return url.replace(/^\/media-files\/(.*)$/, '/api/media/thumb/$1?card=1');
}

/** @param {unknown} n */
export function formatCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (n < 1000) return String(n);
  if (n < 1000000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}K`;
  return `${(n / 1000000).toFixed(n < 10000000 ? 1 : 0)}M`;
}

// A time inside a clip as m:ss, e.g. where on-screen text was seen.
/** @param {unknown} seconds */
export function formatTimestamp(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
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

// A calendar date typed into a form (YYYY-MM-DD), read as local time so it
// doesn't shift a day in timezones west of UTC.
/** @param {string} value */
function formatCalendarDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day)
    return null;
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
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

// Context shown with a reverse-search match: the caption without its
// hashtags, the hashtags as their own list, and the post date. postedAt is
// unix seconds for library files and YYYY-MM-DD for authorized sources;
// anything else (missing, malformed) gives no date rather than raw text.
/** @param {{ caption?: string, postedAt?: unknown } | null | undefined} context */
export function matchContext(context) {
  const caption = typeof context?.caption === 'string' ? context.caption : '';
  const postedAt = context?.postedAt;
  const date =
    typeof postedAt === 'number'
      ? formatDate(postedAt)
      : typeof postedAt === 'string'
        ? formatCalendarDate(postedAt)
        : null;
  return { caption: captionText(caption), hashtags: extractHashtags(caption), date };
}

/** @param {number} bytes */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${bytes.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
