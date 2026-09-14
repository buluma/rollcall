'use strict';

// Same regex/behavior as public/common.js's extractHashtags() — kept in
// sync by hand since one runs in the browser and the other in Node.
// \p{L}\p{N}_ (Unicode letter/number + underscore) rather than \w, so an
// accented or non-Latin hashtag (#café, #東京) comes back intact instead of
// truncated at the first non-ASCII character. Deduped, original order kept.
function extractHashtags(description) {
    if (!description) return [];
    return Array.from(new Set(description.match(/#[\p{L}\p{N}_]+/gu) || []));
}

// Counts hashtag occurrences across a list of { description } objects —
// one file mentioning the same tag twice in its own caption still only
// counts once for that file, since extractHashtags() dedupes per-file.
// Sorted by count desc, tag asc as a tiebreak (stable, readable ordering).
function collectTagCounts(files) {
    const counts = new Map();
    for (const file of files) {
        for (const tag of extractHashtags(file && file.description)) {
            counts.set(tag, (counts.get(tag) || 0) + 1);
        }
    }
    return Array.from(counts, ([tag, count]) => ({ tag, count })).sort(
        (a, b) => b.count - a.count || a.tag.localeCompare(b.tag),
    );
}

module.exports = { extractHashtags, collectTagCounts };
