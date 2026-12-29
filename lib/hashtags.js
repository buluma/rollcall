'use strict';

// Same regex/behavior as web/src/lib/media-format.js's extractHashtags() — kept in
// sync by hand since one runs in the browser and the other in Node.
// \p{L}\p{N}_ (Unicode letter/number + underscore) rather than \w, so an
// accented or non-Latin hashtag (#café, #東京) comes back intact instead of
// truncated at the first non-ASCII character. Deduped, original order kept.
function extractHashtags(description) {
  if (!description) return [];
  return Array.from(new Set(description.match(/#[\p{L}\p{N}_]+/gu) || []));
}

// Merges only mechanical spelling variants: a non-Latin suffix on a Latin
// tag (#fypシ) and runs of 3+ repeated characters (#fyppppp). Both forms
// are TikTok algorithm-bait padding, not a different topic. Case and
// synonyms (#fy vs #fyp, #foryou) are deliberately left alone; there is
// no rule that tells those apart from genuinely distinct tags.
function canonicalTag(tag) {
  return tag
    .replace(/^(#[\p{Script=Latin}\p{N}_]+)[^\p{Script=Latin}\p{N}_]+$/u, '$1')
    .replace(/(.)\1{2,}/gu, '$1');
}

// Tags so common they say nothing about the media. Flagged rather than
// dropped, so the Albums tab can tuck them away without losing them.
// Compared against the lowercased canonical form.
const GENERIC_TAGS = new Set([
  '#fyp',
  '#fy',
  '#fypage',
  '#foryou',
  '#foryoupage',
  '#viral',
  '#goviral',
  '#viralvideo',
  '#trending',
  '#trend',
  '#tiktok',
  '#capcut',
  '#explore',
  '#explorepage',
  '#xyzbca',
]);

function hasTag(description, tag) {
  const wanted = canonicalTag(tag);
  return extractHashtags(description).some((candidate) => canonicalTag(candidate) === wanted);
}

// Counts hashtag occurrences across a list of { description } objects —
// one file mentioning the same tag (or two variants of it) still only
// counts once for that file. Sorted by count desc, tag asc as a tiebreak
// (stable, readable ordering). With `covers`, each tag also carries the
// newest position and a cover, preferring a detected face over no face.
function collectTagCounts(files, { covers = false, faceMap = {} } = {}) {
  const counts = new Map();
  for (const [index, file] of files.entries()) {
    const tags = new Set(extractHashtags(file && file.description).map(canonicalTag));
    for (const tag of tags) {
      const entry = counts.get(tag);
      // What an album takes up; missing while no size in it is known.
      const totalSize = Number.isFinite(file.size)
        ? (entry?.totalSize || 0) + file.size
        : entry?.totalSize;
      if (entry) {
        if (covers && totalSize !== undefined) entry.totalSize = totalSize;
        entry.count += 1;
        const faces = faceMap[file.url] || [];
        if (
          covers &&
          faces.length &&
          Math.max(...faces.map((face) => Number(face.qualityScore ?? face.score) || 0)) >
            Math.max(
              -1,
              ...(entry.coverFaces || []).map(
                (face) => Number(face.qualityScore ?? face.score) || 0,
              ),
            )
        ) {
          entry.coverUrl = file.url;
          entry.coverFaces = faces;
        }
      } else
        counts.set(tag, {
          tag,
          count: 1,
          generic: GENERIC_TAGS.has(tag.toLowerCase()),
          ...(covers ? { coverUrl: file.url, recentOrder: index } : {}),
          ...(covers && totalSize !== undefined ? { totalSize } : {}),
          ...(covers && faceMap[file.url]?.length ? { coverFaces: faceMap[file.url] } : {}),
        });
    }
  }
  return Array.from(counts.values()).sort(
    (a, b) => b.count - a.count || a.tag.localeCompare(b.tag),
  );
}

module.exports = { extractHashtags, canonicalTag, hasTag, collectTagCounts };
