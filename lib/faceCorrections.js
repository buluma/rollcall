'use strict';

const sqliteStore = require('./sqliteStore');

// What someone decided about single faces, kept for when those faces are
// detected again: a rejected face, and a moved, merged or cover face that left
// the index because its file was missing. A new detection has a new id, so a
// face is recognised by its file, video frame and position (RC-154).
const NAMESPACE = 'face-corrections';
// Boxes of different people in one picture rarely overlap this much.
const SAME_FACE_OVERLAP = 0.4;
const SAME_FRAME_SECONDS = 0.05;

function overlap(a, b) {
  const width = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (!(width > 0 && height > 0)) return 0;
  const shared = width * height;
  return shared / (a.w * a.h + b.w * b.h - shared);
}

function sameFrame(a, b) {
  if (a.frameSec == null || b.frameSec == null) return a.frameSec == b.frameSec;
  return Math.abs(a.frameSec - b.frameSec) < SAME_FRAME_SECONDS;
}

/** Pairs each new face with the earlier one it is, best overlap first. */
function matchFaces(newFaces, earlierFaces) {
  const byFile = Map.groupBy(earlierFaces, (face) => face.mediaUrl);
  const candidates = [];
  for (const face of newFaces) {
    for (const earlier of byFile.get(face.mediaUrl) || []) {
      const score = sameFrame(face, earlier) ? overlap(face, earlier) : 0;
      if (score >= SAME_FACE_OVERLAP) candidates.push({ face, earlier, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const earlierOf = new Map();
  const taken = new Set();
  for (const { face, earlier } of candidates) {
    if (earlierOf.has(face) || taken.has(earlier)) continue;
    earlierOf.set(face, earlier);
    taken.add(earlier);
  }
  return earlierOf;
}

/**
 * Applies what is known about earlier detections to `newFaces`. Leaves out
 * rejected faces, puts moved and merged ones back with their person, and
 * points a person's chosen cover (in `persons`, changed in place) at the new
 * detection. `previousFaces` are the faces of an index that is being replaced.
 * Returns copies of the faces to keep, the rejected ones, and the ids of the
 * earlier faces that were found again.
 */
function applyCorrections(newFaces, previousFaces, persons) {
  const earlierOf = matchFaces(newFaces, [...sqliteStore.listAll(NAMESPACE), ...previousFaces]);
  const coverOf = new Map(
    persons.filter((p) => p.pinnedCoverFaceId).map((p) => [p.pinnedCoverFaceId, p]),
  );
  const faces = [];
  const rejected = [];
  const found = new Set();
  for (const face of newFaces) {
    const earlier = earlierOf.get(face);
    if (earlier?.rejected) {
      rejected.push(face);
      continue;
    }
    faces.push({
      ...face,
      ...(earlier && {
        personId: earlier.personId || null,
        pinnedPersonId: earlier.pinnedPersonId || null,
        ...(earlier.keptPersonId && { keptPersonId: earlier.keptPersonId }),
      }),
    });
    if (!earlier) continue;
    found.add(earlier.id);
    const person = coverOf.get(earlier.id);
    if (person) person.pinnedCoverFaceId = face.id;
  }
  return { faces, rejected, found };
}

function record({ id, mediaUrl, frameSec = null, x, y, w, h }, decision) {
  sqliteStore.set(NAMESPACE, { id, mediaUrl, frameSec, x, y, w, h, ...decision }, id);
}

function rememberRejected(face) {
  record(face, { rejected: true });
}

/** Of faces that leave the index without anyone asking, keeps what was decided. */
function rememberDropped(faces, persons) {
  const covers = new Set(persons.map((person) => person.pinnedCoverFaceId).filter(Boolean));
  for (const face of faces) {
    if (!face.pinnedPersonId && !face.keptPersonId && !covers.has(face.id)) continue;
    record(face, {
      personId: face.personId,
      pinnedPersonId: face.pinnedPersonId || null,
      ...(face.keptPersonId && { keptPersonId: face.keptPersonId }),
    });
  }
}

function forgetWhere(isForgotten) {
  for (const face of sqliteStore.listAll(NAMESPACE))
    if (isForgotten(face)) sqliteStore.remove(NAMESPACE, face.id);
}

/** For faces that are in the index again; `ids` is a set. */
function forgetFaces(ids) {
  forgetWhere((face) => ids.has(face.id));
}

/** For files deleted for good (a set of URLs): another file may get the same name. */
function forgetFiles(urls) {
  forgetWhere((face) => urls.has(face.mediaUrl));
}

module.exports = {
  applyCorrections,
  rememberRejected,
  rememberDropped,
  forgetFaces,
  forgetFiles,
};
