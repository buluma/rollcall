'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./sqliteStore');
const indexer = require('./faceIndexer');
const { MEDIA_ROOT } = require('./config');

// Keep staged Vault crops and decoded frames outside the server's static roots.
// The temporary directory can be on another volume in Docker.
function publish(source, destination) {
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    const local = destination + '.' + require('crypto').randomUUID() + '.tmp';
    try {
      fs.copyFileSync(source, local, fs.constants.COPYFILE_EXCL);
      fs.renameSync(local, destination);
    } finally {
      fs.rmSync(local, { force: true });
    }
  }
}

// Stage the whole person so missing originals leave the previous crops intact.
async function refresh(person, faces, control) {
  const { FACES_DIR, computeFaceQualityScore } = indexer;
  const { bestCrop, extractFrame, groupByLook, mediaUrlToPath, writeFaceCrop } = indexer._private;
  const snapshot = JSON.stringify(faces);
  const unscored = faces.filter((face) => face.portraitScore == null);
  fs.mkdirSync(FACES_DIR, { recursive: true });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-portraits-'));
  try {
    const root = fs.realpathSync(MEDIA_ROOT || path.dirname(FACES_DIR)) + path.sep;
    for (const face of faces) {
      if (!(await control.ready())) return 'cancelled';
      const source = mediaUrlToPath(face.mediaUrl);
      if (
        !source ||
        !fs.statSync(source, { throwIfNoEntry: false })?.isFile() ||
        !fs.realpathSync(source).startsWith(root)
      )
        return 'failed';
      let image = source;
      if (face.frameSec != null) {
        image = path.join(directory, 'frame.jpg');
        if (
          !Number.isFinite(face.frameSec) ||
          face.frameSec < 0 ||
          !(await extractFrame(source, face.frameSec, image))
        )
          return 'failed';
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
      if (!Number.isFinite(crop?.portraitScore)) return 'failed';
      // Existing scores include landmark information that is absent from stored boxes.
      face.portraitScore ??= crop.portraitScore;
    }
    const best = bestCrop(groupByLook(faces)[0]);
    const jpeg = (id) => id + '.jpg';
    fs.copyFileSync(path.join(directory, jpeg(best.id)), path.join(directory, jpeg(person.id)));
    if (!(await control.ready())) return 'cancelled';
    // No awaits between checking the live rows and publishing. A scan,
    // merge, pin or deletion during rendering must win over the staged set.
    const current = store.readFaceIndexEntity('persons', person.id);
    if (
      !current ||
      current.pinnedCoverFaceId ||
      current.faceUrl !== person.faceUrl ||
      JSON.stringify(store.readFacesOf([], [person.id])) !== snapshot
    )
      return 'skipped';
    store.transaction(() => {
      for (const face of unscored) {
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
        publish(path.join(directory, jpeg(id)), path.join(FACES_DIR, jpeg(id)));
    });
    return 'updated';
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function regenerate(
  { apply = false, personId } = {},
  control = { ready: () => true, progress: () => {} },
) {
  if (!(await control.ready())) return;

  const index = indexer._private.loadIndex(['persons'], personId);
  if (index.needsRebuild || !store.readFaceIndex([])) throw new Error('No compatible face index');
  const people = index.persons.filter((person) => personId === undefined || person.id === personId);
  if (personId !== undefined && !people.length) throw new Error('Unknown person');
  const result = { eligible: 0, pinned: 0, skipped: 0, updated: 0, failed: 0 };
  for (const [done, entry] of people.entries()) {
    control.progress({ ...result, done, total: people.length });
    if (!(await control.ready())) return;
    const person = store.readFaceIndexEntity('persons', entry.id);
    if (!person) {
      result.skipped++;
      continue;
    }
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
    const outcome = await refresh(person, faces, control);
    if (outcome === 'cancelled') return;
    result[outcome]++;
  }
  control.progress({ ...result, done: people.length, total: people.length });
  return result;
}

function createPortraitJob(indexing) {
  let status = { state: 'idle', running: false };
  let cancelled = false;
  let task;
  async function ready() {
    // Yield even when a long series of pinned or linked people is skipped.
    await new Promise((resolve) => setImmediate(resolve));
    while (!cancelled && indexing()) {
      status.state = 'waiting';
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!cancelled) status.state = 'running';
    return !cancelled;
  }
  return {
    status: () => ({ ...status }),
    finished: () => task,
    cancel() {
      if (status.running) {
        cancelled = true;
        status.state = 'cancelling';
      }
    },
    start(personId) {
      if (status.running) return false;
      cancelled = false;
      status = {
        jobId: require('crypto').randomUUID(),
        state: 'running',
        running: true,
        done: 0,
        total: 0,
        updated: 0,
        failed: 0,
        pinned: 0,
        skipped: 0,
      };
      task = regenerate(
        { apply: true, personId },
        { ready, progress: (counts) => Object.assign(status, counts) },
      )
        .then(() => {
          status.state = cancelled ? 'cancelled' : 'complete';
        })
        .catch((error) => {
          require('./logger').error('[rollcall] Portrait refresh failed: ' + error.message);
          status.state = 'failed';
        })
        .finally(() => {
          status.running = false;
        });
      return true;
    },
  };
}

module.exports = { regenerate, createPortraitJob };
