'use strict';

// Which faces of one person are worth keeping once there are more than a limit
// (RC-202). An account collects every face in its own posts, and the largest
// had 1,694 on the live library. Who posted a file does not depend on them, so
// beyond some number another clear face of the same person adds nothing.

// Share of the places for other people who keep turning up in an account's
// posts. By quality alone the account's own faces would take every place, and
// nobody could split those people off any more.
const OTHERS_SHARE = 0.2;
// Two faces from different files are what makes someone a regular, so with
// fewer they would no longer be recognised as one the next time.
const FACES_TO_STAY_A_REGULAR = 2;

const countFiles = (faces) => new Set(faces.map(({ mediaUrl }) => mediaUrl)).size;

/**
 * Faces in the order to keep them: what someone decided by hand first, then
 * the clearest face of every file, then every file's second, and so on.
 */
function rankFaces(faces, coverId) {
  const clearest = [...faces].sort((a, b) => (b.qualityScore || 0) - (a.qualityScore || 0));
  const seen = new Map();
  const ranked = clearest.map((face) => {
    const place = seen.get(face.mediaUrl) || 0;
    seen.set(face.mediaUrl, place + 1);
    const byHand = face.id === coverId ? 0 : face.pinnedPersonId || face.keptPersonId ? 1 : 2;
    return { face, place, byHand };
  });
  ranked.sort((a, b) => a.byHand - b.byHand || a.place - b.place);
  return ranked.map(({ face }) => face);
}

/**
 * The faces to keep, as a set of at most `limit`. `main` are the person's own
 * faces, `others` the looks of other people in their files, largest first, and
 * `rest` all remaining faces. `coverId` is a cover chosen by hand.
 */
function chooseFaces({ main, others, rest }, { limit, coverId = null }) {
  const kept = new Set();
  const regulars = others
    .filter((look) => countFiles(look) > 1)
    .map((look) => rankFaces(look, coverId));
  let places = Math.min(Math.floor(limit * OTHERS_SHARE), limit - 1);
  // The largest regulars first get enough to stay one, then everyone one more in turn.
  for (const regular of regulars) {
    if (places < FACES_TO_STAY_A_REGULAR) break;
    for (const face of regular.splice(0, FACES_TO_STAY_A_REGULAR)) kept.add(face);
    places -= FACES_TO_STAY_A_REGULAR;
  }
  while (places > 0 && regulars.some((regular) => regular.length)) {
    for (const regular of regulars) {
      if (!places || !regular.length) continue;
      kept.add(regular.shift());
      places--;
    }
  }
  const fill = [...rankFaces(main, coverId), ...rankFaces([...others.flat(), ...rest], coverId)];
  // Also a cover or a moved face that is not one of the main look.
  const decided = fill.filter(
    (face) => face.id === coverId || face.pinnedPersonId || face.keptPersonId,
  );
  decided.sort((a, b) => (b.id === coverId) - (a.id === coverId));
  for (const face of [...decided, ...fill]) {
    if (kept.size >= limit) break;
    kept.add(face);
  }
  return kept;
}

module.exports = { chooseFaces };
