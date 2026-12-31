'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./sqliteStore');
const indexer = require('./faceIndexer');
const { MEDIA_ROOT } = require('./config');

// Prepare JPEGs on the destination volume before taking the write lock.
// Only renames and a single score update belong in the commit section.
function publish(personId, scores, files) {
  const installed = [];
  try {
    store.transaction(() => {
      store.updatePortraitScores(personId, scores);
      for (const file of files) {
        const existed = fs.existsSync(file.destination);
        if (existed) fs.renameSync(file.destination, file.backup);
        installed.push({ ...file, existed });
        fs.renameSync(file.staged, file.destination);
      }
    });
  } catch (error) {
    // SQLite rolls back scores on a failed rename or commit, but cannot
    // restore JPEGs. Undo replacements and remove newly created crops.
    const failures = [];
    for (const file of installed.reverse()) {
      try {
        if (file.existed) fs.renameSync(file.backup, file.destination);
        else fs.rmSync(file.destination, { force: true });
      } catch (restoreError) {
        failures.push(restoreError);
      }
    }
    if (failures.length)
      throw new AggregateError([error, ...failures], 'Portrait rollback incomplete');
    throw error;
  }
}

// Stage the whole person so missing originals leave the previous crops intact.
async function refresh(person, faces, control) {
  const { FACES_DIR, computeFaceQualityScore } = indexer;
  const { bestCrop, extractFrame, groupByLookAsync, mediaUrlToPath, writeFaceCrop } =
    indexer._private;
  // Avoid serialising every embedding twice when no writes intervened.
  const revision = store.changeToken();
  const original = faces.slice();
  const scores = {};
  fs.mkdirSync(FACES_DIR, { recursive: true });
  // Keep full video frames outside the static roots. Stage JPEGs alongside
  // the crop directory so publication never copies across volumes.
  const directory = await fs.promises.mkdtemp(path.join(path.dirname(FACES_DIR), '.portraits-'));
  let frames;
  let keepBackups = false;
  try {
    const root = fs.realpathSync(MEDIA_ROOT || path.dirname(FACES_DIR)) + path.sep;
    for (const [index, face] of faces.entries()) {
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
        frames ??= await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rollcall-frames-'));
        image = path.join(frames, 'frame.jpg');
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
      if (face.portraitScore == null) {
        scores[face.id] = crop.portraitScore;
        faces[index] = { ...face, portraitScore: crop.portraitScore };
      }
    }
    const looks = await groupByLookAsync(faces, control.ready);
    if (!looks) return 'cancelled';
    const best = bestCrop(looks[0]);
    const files = [...faces, person].map(({ id }) => ({
      staged: path.join(directory, id + '.jpg'),
      destination: path.join(FACES_DIR, id + '.jpg'),
      backup: path.join(directory, id + '.previous'),
    }));
    await fs.promises.copyFile(path.join(directory, best.id + '.jpg'), files.at(-1).staged);
    if (!(await control.ready())) return 'cancelled';
    // No awaits between checking the live rows and publishing. A scan,
    // merge, pin or deletion during rendering must win over the staged set.
    const current = store.readFaceIndexEntity('persons', person.id);
    if (
      !current ||
      current.pinnedCoverFaceId ||
      current.faceUrl !== person.faceUrl ||
      (store.changeToken() !== revision &&
        JSON.stringify(store.readFacesOf([], [person.id])) !== JSON.stringify(original))
    )
      return 'skipped';
    try {
      publish(person.id, scores, files);
    } catch (error) {
      keepBackups = error instanceof AggregateError;
      throw error;
    }
    return 'updated';
  } finally {
    if (frames) await fs.promises.rm(frames, { recursive: true, force: true });
    if (!keepBackups) await fs.promises.rm(directory, { recursive: true, force: true });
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
    cancel(jobId) {
      if (!status.running || status.jobId !== jobId) return false;
      cancelled = true;
      status.state = 'cancelling';
      return true;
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
