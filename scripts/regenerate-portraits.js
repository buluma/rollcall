#!/usr/bin/env bun
'use strict';

const fs = require('fs');
const path = require('path');
const store = require('../lib/sqliteStore');
const {
  FACES_DIR,
  computeFaceQualityScore,
  _private: { bestCrop, extractFrame, groupByLook, loadIndex, mediaUrlToPath, writeFaceCrop },
} = require('../lib/faceIndexer');
const { MEDIA_ROOT } = require('../lib/config');

// Run offline, with one writer. Stage one person's crops before replacing
// anything so a missing original or a failed video seek leaves the set intact.
async function refresh(person, faces) {
  fs.mkdirSync(FACES_DIR, { recursive: true });
  const directory = fs.mkdtempSync(path.join(FACES_DIR, '.portraits-'));
  try {
    const root = fs.realpathSync(MEDIA_ROOT || path.dirname(FACES_DIR)) + path.sep;
    for (const face of faces) {
      const source = mediaUrlToPath(face.mediaUrl);
      if (
        !source ||
        !fs.statSync(source, { throwIfNoEntry: false })?.isFile() ||
        !fs.realpathSync(source).startsWith(root)
      )
        return false;
      let image = source;
      if (face.frameSec != null) {
        image = path.join(directory, 'frame.jpg');
        if (
          !Number.isFinite(face.frameSec) ||
          face.frameSec < 0 ||
          !(await extractFrame(source, face.frameSec, image))
        )
          return false;
      }
      const crop = await writeFaceCrop(
        image,
        face,
        face.id,
        face.qualityScore ?? computeFaceQualityScore(face),
        directory,
      );
      // FFmpeg may exit successfully without writing a frame beyond EOF.
      // Never let the next seek reuse a previous thumbnail.
      if (image !== source) fs.unlinkSync(image);
      if (!Number.isFinite(crop?.portraitScore)) return false;
      // Existing scores include landmark information that is absent from stored boxes.
      face.portraitScore ??= crop.portraitScore;
    }
    const best = bestCrop(groupByLook(faces)[0]);
    const jpeg = (id) => id + '.jpg';
    fs.copyFileSync(path.join(directory, jpeg(best.id)), path.join(directory, jpeg(person.id)));
    store.transaction(() => {
      for (const face of faces) {
        if (
          !store.updateFaceIndexEntity(
            'faces',
            face.id,
            (row) => (row.portraitScore = face.portraitScore),
          )
        )
          throw new Error('Face no longer exists');
      }
      for (const { id } of [...faces, person])
        fs.renameSync(path.join(directory, jpeg(id)), path.join(FACES_DIR, jpeg(id)));
    });
    return true;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function regenerate({ apply = false, personId } = {}) {
  const index = loadIndex(['persons'], personId);
  if (index.needsRebuild || !store.readFaceIndex([])) throw new Error('No compatible face index');
  const people = index.persons.filter((person) => personId === undefined || person.id === personId);
  if (personId !== undefined && !people.length) throw new Error('Unknown person');
  const result = { eligible: 0, pinned: 0, skipped: 0, updated: 0, failed: 0 };
  for (const person of people) {
    if (person.pinnedCoverFaceId) {
      result.pinned++;
      continue;
    }
    const faces = store.readFacesOf([], [person.id]);
    if (
      !/^person_[\w-]+$/.test(person.id) ||
      person.faceUrl !== '/api/media/face/' + person.id + '.jpg' ||
      !faces.length ||
      !faces.every(
        (face) =>
          /^face_[\w-]+$/.test(face.id) &&
          face.cropUrl === '/api/media/face/' + face.id + '.jpg' &&
          [face.x, face.y, face.w, face.h].every(Number.isFinite) &&
          face.w > 0 &&
          face.h > 0 &&
          face.embedding?.length,
      )
    ) {
      result.skipped++;
      continue;
    }
    result.eligible++;
    if (!apply) continue;
    if (await refresh(person, faces)) result.updated++;
    else result.failed++;
  }
  return result;
}

async function main(args) {
  const { values } = require('node:util').parseArgs({
    args,
    options: { apply: { type: 'boolean' }, person: { type: 'string' } },
  });
  const result = await regenerate({ apply: values.apply, personId: values.person });
  console.log(values.apply ? 'Applied' : 'Dry run', result);
  if (result.failed) process.exitCode = 1;
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
module.exports = { regenerate };
