'use strict';

// Labels seen on screen: the site addresses, @handles and well-known app
// names in the text OCR read from each file (lib/ocrIndex.js), so watermarked
// media can be browsed by where it came from. Nothing is stored: labels are
// worked out from the OCR text of whichever files the caller passes in. Pass
// only files the caller may see, because which labels exist, how they are
// merged and their counts all follow from that list.
//
// A handle on screen may be a reply or a tag, so it is only ever something to
// filter by, never evidence of who a file's author is.

const MIN_FILES = 3;
const COVER_COUNT = 3;
// OCR misreads names. A site is folded into one seen in at least this many
// times more files when it looks like a cropped or misread copy of it.
const MERGE_RATIO = 2;
// Shorter names sit one letter apart from too many real ones.
const MIN_MISREAD_LENGTH = 7;
const MIN_CROPPED_LENGTH = 2;

const APPS = [
  'CapCut',
  'Facebook',
  'Instagram',
  'Snapchat',
  'Telegram',
  'TikTok',
  'WhatsApp',
  'YouTube',
];
const APP_BY_NAME = new Map(APPS.map((name) => [name.toLowerCase(), name]));

// Not after "@": that is an email address or a handle with dots in it.
const SITE =
  /(?<![a-z0-9@._-]|@\s)(?:[a-z0-9-]+\.\s?)+(?:com|net|org|co\.[a-z]{2}|co|tv|me|io|app|xxx|porn)(?![a-z0-9-])/g;
const HANDLE = /(?<![a-z0-9._-])@(\s?)([a-z0-9_.]{3,})(?:\s([a-z0-9_.]+))?/g;
const APP = /\b(?:capcut|facebook|instagram|snapchat|telegram|tik\s?tok|whatsapp|youtube)\b/g;

const siteName = (site) => site.slice(0, site.indexOf('.'));
const trimDots = (text) => text.replace(/^\.+|\.+$/g, '');

// "dinner @ home" is not a handle; "@ garden_club" is one read with a gap.
function isHandle(name, spaced) {
  if (name.length < 3 || !/[a-z]/.test(name)) return false;
  return !spaced || name.length >= 8 || /[0-9_]/.test(name);
}

function readText(text) {
  const lower = text.toLowerCase();
  const apps = new Set();
  const sites = new Set();
  for (const [match] of lower.matchAll(APP)) apps.add(APP_BY_NAME.get(match.replace(/\s/g, '')));
  for (const [match] of lower.matchAll(SITE)) {
    const site = match.replace(/\s/g, '').replace(/^(?:www\.)+/, '');
    const app = APP_BY_NAME.get(siteName(site));
    if (app) apps.add(app);
    else if (site.includes('.')) sites.add(site);
  }
  // Each handle with the reading that includes the next word, for when an
  // underscore was read as a space.
  const handles = [];
  for (const [, space, raw, next] of lower.matchAll(HANDLE)) {
    const name = trimDots(raw);
    if (!isHandle(name, Boolean(space))) continue;
    handles.push({ name: `@${name}`, joined: next ? `@${name}_${trimDots(next)}` : null });
  }
  return { apps, sites, handles };
}

// Whether one letter was changed, added or dropped between `a` and `b`.
function oneEditApart(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(short.length === long.length ? i + 1 : i) === long.slice(i + 1);
}

function isCopyOf(site, common) {
  if (site.endsWith(`.${common}`)) return true;
  const length = siteName(site).length;
  if (length >= MIN_CROPPED_LENGTH && common.endsWith(site)) return true;
  return length >= MIN_MISREAD_LENGTH && oneEditApart(site, common);
}

// Maps every site to the common one it is a copy of, or to itself.
function mergeSites(counts) {
  const canonical = new Map();
  const common = [];
  const byCount = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [site, count] of byCount) {
    const match = common.find(
      (other) => counts.get(other) >= count * MERGE_RATIO && isCopyOf(site, other),
    );
    if (!match) common.push(site);
    canonical.set(site, match || site);
  }
  return canonical;
}

/**
 * Every label in the files' text, with the files that show it.
 * @param {{url: string}[]} files
 * @param {(url: string) => string} textFor
 * @returns {Map<string, {label: string, kind: 'site' | 'handle' | 'app', files: Set<object>}>}
 */
function groupByLabel(files, textFor) {
  const read = [];
  const siteCounts = new Map();
  const handleNames = new Set();
  for (const file of files) {
    const text = textFor(file.url);
    if (!text) continue;
    const found = readText(text);
    read.push({ file, ...found });
    for (const site of found.sites) siteCounts.set(site, (siteCounts.get(site) || 0) + 1);
    for (const { name } of found.handles) handleNames.add(name);
  }
  const canonical = mergeSites(siteCounts);
  const groups = new Map();
  const add = (label, kind, file) => {
    if (!groups.has(label)) groups.set(label, { label, kind, files: new Set() });
    groups.get(label).files.add(file);
  };
  for (const { file, apps, sites, handles } of read) {
    for (const app of apps) add(app, 'app', file);
    for (const site of sites) add(canonical.get(site), 'site', file);
    for (const { name, joined } of handles) {
      add(joined && handleNames.has(joined) ? joined : name, 'handle', file);
    }
  }
  return groups;
}

/**
 * Labels seen in at least MIN_FILES files, most files first, each with its
 * newest files as covers.
 * @param {{url: string, createdAt?: number}[]} files
 * @param {(url: string) => string} textFor
 */
function collectScreenLabels(files, textFor) {
  return [...groupByLabel(files, textFor).values()]
    .filter((group) => group.files.size >= MIN_FILES)
    .map(({ label, kind, files: seen }) => ({
      label,
      kind,
      count: seen.size,
      covers: [...seen]
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || a.url.localeCompare(b.url))
        .slice(0, COVER_COUNT)
        .map((file) => file.url),
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * URLs of the files showing `label`. Pass the same files as to
 * collectScreenLabels() so the result agrees with the label's count.
 * @param {{url: string}[]} files
 * @param {(url: string) => string} textFor
 * @param {string} label
 * @returns {Set<string>}
 */
function filesWithScreenLabel(files, textFor, label) {
  const wanted = label.trim().toLowerCase();
  for (const group of groupByLabel(files, textFor).values()) {
    if (group.label.toLowerCase() === wanted) {
      return new Set([...group.files].map((file) => file.url));
    }
  }
  return new Set();
}

module.exports = { collectScreenLabels, filesWithScreenLabel };
