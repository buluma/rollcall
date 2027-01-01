'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const logger = require('./logger');
const config = require('./config');
const { isUnidentifiedPerson } = require('./personIdentity');
const sqliteStore = require('./sqliteStore');
const faceCorrections = require('./faceCorrections');
const { chooseFaces } = require('./faceLimit');
const { NO_FACE_URL } = require('./noFace');
const vaultStore = require('./vaultStore');
const faceSidecar = require('./faceSidecarClient');

// Host apps override via ROLLCALL_DATA_DIR; standalone default is ./data under cwd.
const DATA_DIR = config.DATA_DIR || path.join(process.cwd(), 'data');
const FACES_DIR = path.join(DATA_DIR, '.rollcall');
const INDEX_FILE = path.join(DATA_DIR, 'rollcall-index.json'); // one-time migration source

// One-time startup migration: earlier (face-people-indexer-branded) releases
// stored these under face-index.json/.faces/ — rename (not copy) to the
// Rollcall names if the old paths exist and the new ones don't yet. No
// second release cycle is going to read the old names, so there's nothing
// to keep both for. See plans/rebrand-to-rollcall.md §4.3.
(function migrateLegacyDataFiles() {
  const legacyIndexFile = path.join(DATA_DIR, 'face-index.json');
  const legacyFacesDir = path.join(DATA_DIR, '.faces');
  let migrated = false;
  if (fs.existsSync(legacyIndexFile) && !fs.existsSync(INDEX_FILE)) {
    fs.renameSync(legacyIndexFile, INDEX_FILE);
    migrated = true;
  }
  if (fs.existsSync(legacyFacesDir) && !fs.existsSync(FACES_DIR)) {
    fs.renameSync(legacyFacesDir, FACES_DIR);
    migrated = true;
  }
  if (migrated) {
    logger.info(
      '[rollcallIndexer] Data migrated from face-index.json/.faces/ to rollcall-index.json/.rollcall/.',
    );
  }
})();
// Where "/media-files/<rel>" URLs actually resolve to on disk — usually the
// same as DATA_DIR, but overridable
// via ROLLCALL_MEDIA_DIR when the media library lives somewhere else (see
// config.js MEDIA_ROOT).
// path.resolve() so a relative ROLLCALL_MEDIA_DIR/ROLLCALL_DATA_DIR still works —
// mediaUrlToPath()'s containment check below is a plain string prefix
// comparison against an absolute path (from its own path.resolve() call);
// a relative MEDIA_ROOT would never match that prefix and every lookup
// would silently return null.
const MEDIA_ROOT = path.resolve(config.MEDIA_ROOT || DATA_DIR);
const INDEX_VERSION = 2;
const MODEL = 'buffalo_l';
const DIM = 512;
const IMAGE_TYPES = new Set(['image']);
const VIDEO_TYPES = new Set(['video']);

const status = {
  running: false,
  total: 0,
  done: 0,
  error: null,
  phase: 'idle',
  sidecar: 'unknown',
};

function mediaHash(rel) {
  return crypto.createHash('sha1').update(rel).digest('hex');
}

function newId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function emptyIndex(extra = {}) {
  return {
    version: INDEX_VERSION,
    model: MODEL,
    dim: DIM,
    indexed: [],
    indexedUrls: [],
    faces: [],
    persons: [],
    favorites: [],
    favoritePersons: [],
    ignoredDuplicatePairs: [],
    savedCollections: [],
    ...extra,
  };
}

function toFloat32Array(value) {
  if (!value || value.length !== DIM) return null;
  const out = new Float32Array(DIM);
  for (let i = 0; i < DIM; i++) {
    const n = Number(value[i]);
    if (!Number.isFinite(n)) return null;
    out[i] = n;
  }
  return out;
}

// A url that normalizeMediaUrl() returns as it is: nothing encoded, and no part
// that is empty or starts with a dot. Nearly all are, and a scan asks for
// every file several times.
const PLAIN_MEDIA_URL = /^\/media-files(?:\/[\w-][\w.~-]*)+$/;

function normalizeMediaUrl(url) {
  const mediaUrl = String(url || '');
  if (PLAIN_MEDIA_URL.test(mediaUrl)) return mediaUrl;
  if (!mediaUrl.startsWith('/media-files/')) return null;
  const rel = mediaUrl.slice('/media-files/'.length).replace(/\\/g, '/');
  // Segments may be percent-encoded (lib/mediaScanner.js encodes them for
  // URL safety) — validate the decoded form so an encoded ".." can't slip
  // past this traversal guard.
  const decodedParts = rel.split('/').map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  if (!rel || decodedParts.some((part) => part === '..' || part.startsWith('.'))) return null;
  return `/media-files/${rel}`;
}

function mediaUrlToPath(mediaUrl) {
  const normalized = normalizeMediaUrl(mediaUrl);
  if (!normalized) return null;
  const rel = normalized
    .slice('/media-files/'.length)
    .split('/')
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    })
    .join('/');
  const abs = path.resolve(MEDIA_ROOT, rel);
  if (!abs.startsWith(MEDIA_ROOT + path.sep)) return null;
  return abs;
}

function loadFaces(faces) {
  return faces
    .map((face) => ({
      ...face,
      mediaUrl: normalizeMediaUrl(face.mediaUrl),
      // One from memory was checked when it was read, and is shared.
      embedding:
        face.embedding instanceof Float32Array && face.embedding.length === DIM
          ? face.embedding
          : toFloat32Array(face.embedding),
    }))
    .filter((face) => face.mediaUrl && face.embedding);
}

function loadIndex(fields, personId) {
  try {
    const allFaces = personId === undefined && (!fields || fields.includes('faces'));
    const read = () =>
      allFaces
        ? sqliteStore.readSharedFaceIndex(fields)
        : sqliteStore.readFaceIndex(fields, personId);
    let raw = read();
    if (raw === undefined && sqliteStore.importJson('face-index', INDEX_FILE, null)) raw = read();
    if (!raw) return emptyIndex();
    if (raw?.version !== INDEX_VERSION || raw?.model !== MODEL || raw?.dim !== DIM) {
      return emptyIndex({
        legacyPersons: Array.isArray(raw?.persons) ? raw.persons : [],
        favorites: Array.isArray(raw?.favorites) ? raw.favorites : [],
        favoritePersons: Array.isArray(raw?.favoritePersons) ? raw.favoritePersons : [],
        ignoredDuplicatePairs: Array.isArray(raw?.ignoredDuplicatePairs)
          ? raw.ignoredDuplicatePairs
          : [],
        savedCollections: Array.isArray(raw?.savedCollections) ? raw.savedCollections : [],
        needsRebuild: true,
      });
    }

    const faces = loadFaces(raw.faces || []);

    const persons = (raw.persons || []).map((person) => ({
      ...person,
      centroid: toFloat32Array(person.centroid),
      mediaUrls: (person.mediaUrls || []).map(normalizeMediaUrl).filter(Boolean),
      jid: person.jid || null,
      // Saved as a thumbnail of one of their files before RC-202.
      ...(person.faceCount === 0 && { faceUrl: NO_FACE_URL }),
    }));

    return emptyIndex({
      indexed: Array.isArray(raw.indexed) ? raw.indexed : [],
      indexedUrls: Array.isArray(raw.indexedUrls)
        ? raw.indexedUrls.map(normalizeMediaUrl).filter(Boolean)
        : [],
      faces,
      persons,
      lastIndexed: raw.lastIndexed || null,
      favorites: Array.isArray(raw.favorites) ? raw.favorites : [],
      favoritePersons: Array.isArray(raw.favoritePersons) ? raw.favoritePersons : [],
      ignoredDuplicatePairs: Array.isArray(raw.ignoredDuplicatePairs)
        ? raw.ignoredDuplicatePairs
        : [],
      savedCollections: Array.isArray(raw.savedCollections) ? raw.savedCollections : [],
    });
  } catch (error) {
    logger.error(
      '[rollcallIndexer] Unable to read index; refusing to treat storage failure as an empty library',
    );
    throw error;
  }
}

function serialiseVector(value) {
  return value ? Array.from(value) : [];
}

// Small curation changes only touch their selected tables. That includes an
// index from an older version: loadIndex() reads it as empty, so saving it
// whole would delete everyone in it before the full scan that replaces it.
function saveIndexFields(index, fields) {
  const metadata = sqliteStore.readFaceIndex([]);
  if (!metadata) {
    const complete = loadIndex();
    for (const field of fields) complete[field] = index[field];
    saveIndex(complete);
    return;
  }
  const changes = Object.fromEntries(fields.map((field) => [field, index[field] || []]));
  if (!metadata.lastIndexed) changes.lastIndexed = Math.floor(Date.now() / 1000);
  sqliteStore.patchFaceIndex(changes);
}

function saveIndex(index) {
  const serialisable = {
    version: INDEX_VERSION,
    model: MODEL,
    dim: DIM,
    indexed: Array.from(new Set(index.indexed || [])),
    indexedUrls: Array.from(new Set(index.indexedUrls || [])),
    // With their embeddings as they are, by which the store knows unchanged faces.
    faces: (index.faces || []).map((face) => (face.embedding ? face : { ...face, embedding: [] })),
    persons: (index.persons || []).map((person) => ({
      ...person,
      centroid: serialiseVector(person.centroid),
    })),
    lastIndexed: index.lastIndexed || Math.floor(Date.now() / 1000),
    favorites: index.favorites || [],
    favoritePersons: index.favoritePersons || [],
    ignoredDuplicatePairs: index.ignoredDuplicatePairs || [],
    savedCollections: index.savedCollections || [],
  };
  // Full snapshots are reserved for rebuilds and mutations spanning faces
  // and persons. Curation changes use selected tables or one entity row.
  sqliteStore.transaction(() => {
    vaultStore.captureIndexedMedia(serialisable.persons, MEDIA_ROOT);
    sqliteStore.set('face-index', serialisable);
  });
}

function euclidean(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

const unitVectors = new WeakMap(); // vector -> the same at unit length

function toUnitLength(vector) {
  let unit = unitVectors.get(vector);
  if (!unit) {
    let sum = 0;
    for (const value of vector) sum += value * value;
    const length = Math.sqrt(sum) || 1;
    unit = Float64Array.from(vector, (value) => value / length);
    unitVectors.set(vector, unit);
  }
  return unit;
}

/**
 * How far apart two people (or a group of faces and a person) look. An average
 * of faces gets shorter the more they vary, and short vectors are close to
 * everything: compared as stored, 27 to 52% of different people were within
 * the cluster epsilon. At unit length none of 6,000 were, while 92 to 100% of
 * the same people still are (RC-150).
 */
function lookDistance(a, b) {
  if (!a || !b || a.length !== b.length) return Infinity;
  return euclidean(toUnitLength(a), toUnitLength(b));
}

function centroid(vecs, weights = null) {
  if (!Array.isArray(vecs) || !vecs.length) return null;
  const out = new Float32Array(DIM);
  let totalWeight = 0;
  for (let vi = 0; vi < vecs.length; vi++) {
    const vec = vecs[vi];
    if (!vec || vec.length !== DIM) continue;
    const weight =
      Array.isArray(weights) && Number.isFinite(weights[vi]) ? Math.max(0.01, weights[vi]) : 1;
    totalWeight += weight;
    for (let i = 0; i < DIM; i++) out[i] += vec[i] * weight;
  }
  if (totalWeight <= 0) return null;
  for (let i = 0; i < DIM; i++) out[i] /= totalWeight;
  return out;
}

function computeFaceQualityScore(face) {
  if (!face) return 0;
  const score = Number.isFinite(Number(face.score))
    ? Math.max(0, Math.min(1, Number(face.score)))
    : 0.5;
  const w = Math.max(0, Number(face.w) || 0);
  const h = Math.max(0, Number(face.h) || 0);
  const sizeNorm = Math.max(0, Math.min(1, Math.min(w, h) / 120));
  const ratio = w > 0 && h > 0 ? w / h : 1;
  const aspectNorm = Math.max(0, Math.min(1, 1 - Math.min(1, Math.abs(Math.log(ratio)))));
  return score * 0.5 + sizeNorm * 0.35 + aspectNorm * 0.15;
}

/**
 * Average pairwise euclidean distance across all embeddings for a person.
 * Lower means tighter grouping. Returns 0 for fewer than two embeddings.
 */
function computePersonConfidence(person) {
  const embeddings = person?.descriptors || person?.embeddings || [];
  if (embeddings.length < 2) return 0;

  let totalDist = 0;
  let pairCount = 0;
  for (let i = 0; i < embeddings.length; i++) {
    for (let j = i + 1; j < embeddings.length; j++) {
      totalDist += euclidean(embeddings[i], embeddings[j]);
      pairCount++;
    }
  }
  return pairCount > 0 ? totalDist / pairCount : 0;
}

/**
 * The share of a person's clearest faces that are in the largest look, 0 for a
 * single face. Clients get it as `confidence`. An average distance can't tell
 * this: on the live library someone whose faces all look alike scored about 68%
 * that way, and someone of whom only half do about 61% (RC-170).
 */
function computeLookShare(faces) {
  if (!Array.isArray(faces) || faces.length < 2) return 0;
  const clearest = [...faces]
    .sort((a, b) => (b.qualityScore || 0) - (a.qualityScore || 0))
    .slice(0, EVIDENCE_FACE_LIMIT);
  return groupByLook(clearest)[0].length / clearest.length;
}

// Borrowed from TGDL's face crop endpoint — uses 40% padding around the
// face box, then resizes to a square thumbnail with cover-fit centering.
// TGDL reference: src/web/routes/ai.js `/ai/faces/:id/crop` (pad = 0.4)
const FACE_CROP_PAD = 0.4;
// web/static/app.css renders these at `minmax(220px, 1fr)` in the persons grid —
// a 160px raster was always upscaled by the browser (and on a >1x-density
// screen, upscaled further still), softening the crop again on top of
// whatever the resize step produced. Sized so a normal window's card gets a
// single clean downscale from us instead of an upscale from the browser.
const FACE_CROP_SIZE = 320;

function cropBox(box, width, height) {
  // Shift the square inside the image at edges instead of clipping one
  // side and letting cover-fit resize cut off the other. Allow for hair.
  const side = Math.min(
    width,
    height,
    Math.round(Math.max(box.w, box.h) * (1 + 2 * FACE_CROP_PAD)),
  );
  const x = Math.max(0, Math.min(width - side, Math.round(box.x + box.w / 2 - side / 2)));
  const y = Math.max(0, Math.min(height - side, Math.round(box.y + box.h / 2 - side * 0.55)));
  return { x, y, w: side, h: side };
}

async function writeFaceCrop(imagePath, face, cropId, qualityScore, directory = FACES_DIR) {
  try {
    const sharp = require('sharp');
    // The sidecar applies a photo's EXIF rotation tag before it looks for faces,
    // so the box only fits the upright picture and its sizes (RC-176).
    const src = sharp(imagePath).rotate();
    const { width, height } = (await src.metadata()).autoOrient;
    const box = cropBox(face, width, height);
    if (box.w <= 0 || box.h <= 0) return null;

    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });

    // Extract padded region, then resize to a square cover-fit thumbnail.
    // This mirrors TGDL's approach: pad=0.4 → extract → resize(size, size, cover).
    // canvas (Cairo)'s resize used to do this and came out visibly soft —
    // sharp's default lanczos3 kernel is markedly sharper for the same
    // downscale (measured ~2x on a Laplacian-variance sharpness check).
    const size = FACE_CROP_SIZE;
    const fileName = `${cropId}.jpg`;
    const buffer = await src
      .extract({
        left: box.x,
        top: box.y,
        width: Math.round(box.w),
        height: Math.round(box.h),
      })
      .resize(size, size, { fit: 'cover' })
      .jpeg({ quality: 85 })
      .toBuffer();
    fs.writeFileSync(path.join(directory, fileName), buffer);
    const cropUrl = `/api/media/face/${fileName}`;
    const scale = size / box.w;
    try {
      // imageQuality also uses this module's detector score. Load it only
      // after initialization and keep a usable crop if measurement fails.
      const portraitScore = await require('./imageQuality').scorePortrait(
        buffer,
        {
          x: (face.x - box.x) * scale,
          y: (face.y - box.y) * scale,
          w: face.w * scale,
          h: face.h * scale,
          landmarks: face.landmarks,
        },
        qualityScore,
      );
      return { cropUrl, portraitScore };
    } catch (err) {
      logger.warn?.(`[rollcallIndexer] portrait scoring failed: ${err.message}`);
      return { cropUrl };
    }
  } catch (err) {
    logger.warn?.(`[rollcallIndexer] crop failed for ${imagePath}: ${err.message}`);
    return null;
  }
}

function execFilePromise(command, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(command, args, opts, (err, stdout, stderr) => {
      resolve({ err, stdout, stderr });
    });
  });
}

async function probeVideoDuration(absPath) {
  const result = await execFilePromise(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      absPath,
    ],
    { timeout: 10000 },
  );
  if (result.err) return 0;
  const duration = Number.parseFloat(result.stdout);
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

async function extractFrame(absPath, second, out) {
  const result = await execFilePromise(
    'ffmpeg',
    ['-y', '-ss', String(second), '-i', absPath, '-frames:v', '1', '-q:v', '2', out],
    { timeout: 30000 },
  );
  return !result.err && fs.existsSync(out);
}

async function extractVideoFrames(absPath) {
  if (!config.ROLLCALL_SCAN_VIDEO) return { frames: [], cleanup: () => {} };

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-faces-'));
  const cleanup = () => fs.rmSync(tempDir, { recursive: true, force: true });
  const maxFrames = Math.max(1, Number(config.ROLLCALL_VIDEO_MAX_FRAMES) || 3);
  const minSpacing = Math.max(0, Number(config.ROLLCALL_VIDEO_MIN_SPACING_SEC) || 2);
  const duration = await probeVideoDuration(absPath);
  const frames = [];

  let seconds = [0];
  if (duration > 0) {
    const span = Math.max(duration - 0.5, 0);
    const wanted = Math.min(maxFrames, Math.max(1, Math.floor(duration / Math.max(1, minSpacing))));
    seconds = Array.from({ length: wanted }, (_, i) => {
      if (wanted === 1) return Math.min(duration * 0.1, span);
      return Math.min(span, (span * i) / (wanted - 1));
    });
  }

  for (let i = 0; i < Math.min(maxFrames, seconds.length); i++) {
    const out = path.join(tempDir, `frame-${i}.jpg`);
    if (await extractFrame(absPath, seconds[i], out))
      frames.push({ path: out, frameSec: seconds[i] });
  }

  return { frames, cleanup };
}

async function detectInImage(absPath, mediaUrl, frameSec = null, sourceHandle = null) {
  const result = await faceSidecar.detectFaces(absPath);
  if (!result.ok) {
    // result.status is only set when the sidecar actually answered (see
    // requestJson in faceSidecarClient.js) — a real rejection of this
    // specific file (bad_request/image_decode_failed and the like) is a
    // permanent failure, retrying won't help. No status at all means the
    // request never got a response (network error, timeout, sidecar
    // down) — transient, worth retrying next scan rather than writing
    // this file off forever. So is a 503: the sidecar could not load its
    // model, which says nothing about the file (RC-147).
    return {
      ok: false,
      error: result.error || 'detect_failed',
      transient: result.status === undefined || result.status === 503,
    };
  }

  const out = [];
  for (const detected of result.faces || []) {
    const faceId = newId('face');
    const qualityScore = computeFaceQualityScore(detected);
    const crop = await writeFaceCrop(absPath, detected, faceId, qualityScore);
    out.push({
      id: faceId,
      mediaUrl,
      frameSec,
      x: detected.x,
      y: detected.y,
      w: detected.w,
      h: detected.h,
      score: detected.score,
      qualityScore,
      embedding: detected.embedding,
      personId: null,
      cropUrl: crop?.cropUrl ?? null,
      portraitScore: crop?.portraitScore,
      // Which TikTok @handle this file was downloaded from (null for
      // pre-existing/manually-added media) — rebuildPersons() uses it
      // to default-name a newly-discovered person after the account,
      // see there for the exact rule.
      sourceHandle,
    });
  }

  return { ok: true, faces: out };
}

async function indexFile(file) {
  const mediaUrl = normalizeMediaUrl(file?.url);
  if (!mediaUrl) return { ok: true, faces: [] };
  const absPath = mediaUrlToPath(mediaUrl);
  // Transient, not a clean ok:true — a file can be legitimately missing
  // for a moment (write still in flight, deleted in the window between
  // this scan's file list being built and this file's turn coming up).
  // Reporting ok:true here would mark it indexed with zero faces and it
  // would never be looked at again; a truly-gone file just won't be in
  // the next scan's file list, so nothing loops forever over it.
  if (!absPath || !fs.existsSync(absPath))
    return { ok: false, error: 'file_missing', transient: true };

  // Two different callers hand this two different shapes for the same
  // handle: tiktokDownload.js's onDownloaded hook (immediate post-download
  // indexing) sets a flat file.sourceHandle, while a rescan
  // (mediaScanner.js's scanMediaDir -> mediaMeta.applyMediaMeta) nests it
  // under file.author.handle instead — that's the shape the /persons and
  // /media-list JSON responses also read, so it can't be flattened there
  // without changing the API's response shape. Accept either here rather
  // than picking one, so a full rescan doesn't silently lose handle
  // attribution that a fresh download would have kept.
  const sourceHandle = file.sourceHandle || file.author?.handle || null;

  if (IMAGE_TYPES.has(file.type)) {
    return detectInImage(absPath, mediaUrl, null, sourceHandle);
  }

  if (VIDEO_TYPES.has(file.type)) {
    if (!config.ROLLCALL_SCAN_VIDEO) return { ok: true, faces: [] };
    const { frames, cleanup } = await extractVideoFrames(absPath);
    try {
      const faces = [];
      for (const frame of frames) {
        const result = await detectInImage(frame.path, mediaUrl, frame.frameSec, sourceHandle);
        if (!result.ok) return result;
        faces.push(...result.faces);
      }
      return { ok: true, faces };
    } finally {
      cleanup();
    }
  }

  return { ok: true, faces: [] };
}

// Files attached to a person by hand (linkPersonMedia()) or because they came
// from the person's account (linkAccountMedia()), whether or not a face of
// theirs was found in them. They are part of mediaUrls too, and keep a person
// alive who has no faces at all.
function linkedMediaUrls(person) {
  return person.linkedMediaUrls || [];
}

// The files a person's own faces were found in. A linked file says who is in
// it but not which of its faces is theirs, so it must never count as evidence
// when a cluster is matched to a person.
function faceMediaUrls(person) {
  const linked = new Set(linkedMediaUrls(person));
  return (person.mediaUrls || []).filter((url) => !linked.has(url));
}

// The record of a person who has linked files but no faces (any more).
function personWithoutFaces(person, linked = linkedMediaUrls(person)) {
  return {
    ...person,
    faceUrl: NO_FACE_URL,
    mediaUrls: [...linked],
    linkedMediaUrls: [...linked],
    faceCount: 0,
    ...(person.droppedFaces && { droppedFaces: 0 }),
    centroid: null,
    lookShare: 0,
    sourceHandles: [],
    pinnedCoverFaceId: null,
  };
}

// For a person whose last face is gone: linked files keep them, otherwise
// they leave the index.
function retirePersonWithoutFaces(index, person) {
  if (linkedMediaUrls(person).length) Object.assign(person, personWithoutFaces(person));
  else index.persons = index.persons.filter((item) => item.id !== person.id);
}

// Faces that were not kept (limitFaces()) leave two things on their person: how
// many there were, and the files that have no other face in the index, which
// still count as files with a face. Those files are linked too, so one that was
// deleted or taken off the person since is no longer in that list.
function droppedFaceUrls(person) {
  const linked = new Set(linkedMediaUrls(person));
  return (person.droppedFaceUrls || []).filter((url) => linked.has(url));
}

/** Gives `person` what `others`, earlier records or a merged person, still know of dropped faces. */
function keepDroppedFaces(person, others) {
  const all = [person, ...others.filter((other) => other !== person)];
  const count = all.reduce((sum, { droppedFaces = 0 }) => sum + droppedFaces, 0);
  const urls = new Set(all.flatMap(({ droppedFaceUrls: known = [] }) => known));
  if (count) person.droppedFaces = count;
  if (urls.size) person.droppedFaceUrls = [...urls];
}

// Persons are rebuilt from faces alone, so put the linked files back onto the
// people who have them, and bring back those who have nothing else.
function restoreLinkedMedia(persons, oldPersons) {
  for (const old of oldPersons) {
    const person = persons.find((item) => item.id === old.id);
    if (person) keepDroppedFaces(person, [old]);
    const linked = linkedMediaUrls(old).filter((url) => {
      const absPath = mediaUrlToPath(url);
      return absPath && fs.existsSync(absPath);
    });
    if (!linked.length) continue;
    if (!person) {
      persons.push(personWithoutFaces(old, linked));
      continue;
    }
    person.linkedMediaUrls = linked;
    person.mediaUrls = Array.from(new Set([...(person.mediaUrls || []), ...linked]));
  }
}

// A person made by hand before their file was scanned gets the faces the scan
// then finds, but only when nothing has to be guessed: every file of the
// cluster is linked to them and to nobody else without faces, and the cluster
// holds every face in those files.
function matchLinkedPerson(oldPersons, clusterFaces, allFaces, claimed) {
  const urls = new Set(clusterFaces.map((face) => face.mediaUrl));
  const candidates = oldPersons.filter(
    (person) => !person.faceCount && linkedMediaUrls(person).some((url) => urls.has(url)),
  );
  if (candidates.length !== 1 || claimed.has(candidates[0].id)) return null;
  const linked = new Set(linkedMediaUrls(candidates[0]));
  if (![...urls].every((url) => linked.has(url))) return null;
  const members = new Set(clusterFaces);
  return allFaces.some((face) => urls.has(face.mediaUrl) && !members.has(face))
    ? null
    : candidates[0];
}

function mediaOverlapScore(person, faces, pinnedMediaUrls) {
  const personUrls = new Set(faceMediaUrls(person).map(normalizeMediaUrl).filter(Boolean));
  if (!personUrls.size) return { score: 0, personUrlCount: 0 };
  const clusterUrls = new Set(
    faces.map((face) => normalizeMediaUrl(face.mediaUrl)).filter(Boolean),
  );
  let score = 0;
  for (const url of clusterUrls) {
    if (personUrls.has(url)) score++;
  }
  // A file that only made it into person.mediaUrls via a currently-pinned
  // face can never appear on the clustering side of this comparison again
  // (pinned faces are permanently excluded from clusterFaces() — see
  // rebuildPersons) — counting it against this person's total would make
  // their own genuinely-returning cluster mathematically unable to reach a
  // majority once any of their faces are pinned elsewhere.
  let personUrlCount = personUrls.size;
  if (pinnedMediaUrls?.size) {
    for (const url of personUrls) {
      if (pinnedMediaUrls.has(url)) personUrlCount--;
    }
  }
  return { score, personUrlCount };
}

// The person most of these faces belonged to before this rebuild, if any.
function previousOwner(clusterFaces, previousPersonIds) {
  const counts = new Map();
  for (const face of clusterFaces) {
    const id = previousPersonIds.get(face);
    if (id) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const [id, count] = [...counts].sort((a, b) => b[1] - a[1])[0] || [];
  return count > clusterFaces.length / 2 ? id : null;
}

/**
 * Splits a cluster that holds most of the faces of several people who must not
 * be joined: those with a name of their own, and those marked "Keep separate"
 * from each other. A face that looks like two of them can connect them, and
 * the larger one would take over the other's faces, name included. Each keeps
 * their faces, and everyone else's go to the nearest of them. `ownerId` says
 * whose a returned cluster is, whatever its size (RC-154).
 */
function keepPeopleApart(cluster, faces, { persons, previousPersonIds, ignoredPairs }) {
  const members = cluster.memberIdxs.filter((idx) => faces[idx]);
  const byOwner = Map.groupBy(members, (idx) => previousPersonIds.get(faces[idx]) || null);
  byOwner.delete(null);
  const present = persons.filter((person) => {
    const own = byOwner.get(person.id)?.length || 0;
    if (!own) return false;
    let total = 0;
    for (const face of faces) if (previousPersonIds.get(face) === person.id) total++;
    return own > total / 2;
  });
  const separate = (a, b) => a !== b && ignoredPairs.has([a.id, b.id].sort().join(':'));
  const kept = present.filter(
    (person) => person.nameSource === 'custom' || present.some((other) => separate(person, other)),
  );
  if (!kept.length) return [cluster];
  if (kept.length === 1) return [{ ...cluster, ownerId: kept[0].id }];

  const groups = new Map(kept.map((person) => [person.id, [...byOwner.get(person.id)]]));
  const centers = kept.map((person) => ({
    id: person.id,
    center: centroid(groups.get(person.id).map((idx) => faces[idx].embedding)),
  }));
  for (const idx of members) {
    if (groups.has(previousPersonIds.get(faces[idx]))) continue;
    const distances = centers.map(({ center }) => lookDistance(center, faces[idx].embedding));
    groups.get(centers[distances.indexOf(Math.min(...distances))].id).push(idx);
  }
  return [...groups].map(([ownerId, memberIdxs]) => ({
    ownerId,
    memberIdxs,
    centroid: centroid(
      memberIdxs.map((idx) => faces[idx].embedding),
      memberIdxs.map((idx) => faces[idx].qualityScore),
    ),
    faceCount: memberIdxs.length,
  }));
}

function matchExistingPerson(
  oldPersons,
  cluster,
  clusterFaces,
  claimed,
  pinnedMediaUrls,
  previousPersonIds,
) {
  let best = null;
  let bestDistance = Infinity;
  const eps = Number(config.ROLLCALL_CLUSTER_EPSILON || 1.05);

  // The person these faces already belong to comes before a nearer one. When
  // another part of that person's faces has claimed them, this part split off:
  // it becomes a person of its own rather than going to whoever is next
  // nearest (RC-149).
  const ownerId = cluster.ownerId || previousOwner(clusterFaces, previousPersonIds);
  const owner = ownerId && oldPersons.find((person) => person?.id === ownerId);
  if (owner) return claimed.has(owner.id) ? null : owner;

  for (const person of oldPersons) {
    if (!person || claimed.has(person.id)) continue;
    if (!person.centroid || !cluster.centroid) continue;
    const dist = lookDistance(person.centroid, cluster.centroid);
    if (dist < bestDistance) {
      bestDistance = dist;
      best = person;
    }
  }
  if (best && bestDistance <= eps) return best;

  // Media-URL overlap is meant to carry one person's own identity across a
  // rebuild that reclustered their faces differently (their centroid moved
  // enough to miss the distance check above, but they're still posting in
  // the same videos as before). A single shared file is far too weak a
  // signal for that: two people who frequently appear together (a friend
  // group's videos) would trip it on their very first genuinely-new
  // cluster, silently relabeling one person's faces under the other's
  // identity. Require the cluster's own media to be *majority* covered by
  // the candidate person's history, not just non-zero, before trusting it.
  const clusterUrls = new Set(
    clusterFaces.map((face) => normalizeMediaUrl(face.mediaUrl)).filter(Boolean),
  );
  if (!clusterUrls.size) return null;

  let bestOverlap = 0;
  let bestPersonUrlCount = 0;
  best = null;
  for (const person of oldPersons) {
    if (!person || claimed.has(person.id)) continue;
    const { score, personUrlCount } = mediaOverlapScore(person, clusterFaces, pinnedMediaUrls);
    if (score > bestOverlap) {
      bestOverlap = score;
      bestPersonUrlCount = personUrlCount;
      best = person;
    }
  }
  // A single shared file still isn't enough just because it happens to be
  // a "majority" of a one-file newcomer cluster (1 > 1/2) — an established
  // person with a large history who merely posted one video alongside a
  // total stranger would still get robbed of their identity. Require the
  // overlap to also be a majority of the *candidate person's own* files:
  // a genuine "this person's history, reclustered" match covers most of
  // both sides (including the common 1-file/1-file case), while "we're
  // both in this one video" only ever covers a sliver of an established
  // person's side once they have more than a couple of files on record.
  // bestPersonUrlCount === 0 means every one of this person's files is
  // currently pinned elsewhere — `0 / 2` makes the majority check below
  // trivially pass for any positive overlap, which is exactly the bug
  // this whole check exists to prevent: an unrelated face from that same
  // pinned-away video would get absorbed into this person's identity too.
  // A person with no eligible history left can't win an overlap match.
  return bestPersonUrlCount > 0 &&
    bestOverlap > clusterUrls.size / 2 &&
    bestOverlap > bestPersonUrlCount / 2
    ? best
    : null;
}

// `pinnedFace` (set by setFaceCover(), resolved by the caller against this
// person's *full* current face set — not just `faces`, the auto-pick's own
// candidate pool, since e.g. the handle-known cover pick below only offers
// its largest sub-cluster as candidates but a manual pin should still win
// even from outside it) wins over the quality-score auto-pick. Pass null/
// undefined for the normal auto-pick — used whenever there's no pin, or the
// pinned face is no longer part of this person (rejected, moved to another
// person, or its media file deleted).
function bestCrop(faces, pinnedFace) {
  // Legacy detections have no pixel measurements. Give those signals
  // neutral weight, retaining the old ordering among legacy candidates.
  const rank = (face) => face.portraitScore ?? (face.qualityScore || 0) * 0.4 + 0.3;
  return pinnedFace || faces.filter((face) => face.cropUrl).sort((a, b) => rank(b) - rank(a))[0];
}

function copyBestCrop(personId, faces, pinnedFace) {
  const best = bestCrop(faces, pinnedFace);
  if (!best?.cropUrl) return `/api/media/face/${personId}.jpg`;
  const fileName = best.cropUrl.split('/').pop();
  const src = path.join(FACES_DIR, fileName);
  const dest = path.join(FACES_DIR, `${personId}.jpg`);
  try {
    if (fs.existsSync(src)) fs.copyFileSync(src, dest);
  } catch {
    // Non-fatal: the route will 404 for the cover until another scan refreshes it.
  }
  return `/api/media/face/${personId}.jpg`;
}

/** Which person each account belongs to, as handle -> person id. */
function mapHandleOwners(persons) {
  const owners = new Map();
  for (const person of persons) {
    if (person.identityHandle) owners.set(person.identityHandle, person.id);
    for (const alias of person.mergedHandleAliases || []) owners.set(alias, person.id);
  }
  return owners;
}

// Whether an account's person still has the cover picked for exactly these
// faces. Their personId is still the one from the last rebuild here; a new
// face has none.
function hasCurrentCover(person, faces) {
  return (
    person.faceCount === faces.length &&
    faces.every((face) => face.personId === person.id) &&
    person.faceUrl === `/api/media/face/${person.id}.jpg` &&
    fs.existsSync(path.join(FACES_DIR, `${person.id}.jpg`))
  );
}

/** The first number after every "Person N" name in use. */
function nextPersonNumber(persons) {
  let next = 1;
  for (const person of persons) {
    const match = /^Person (\d+)$/.exec(person.name || '');
    if (match) next = Math.max(next, Number(match[1]) + 1);
  }
  return next;
}

async function rebuildPersons(index, oldIndex) {
  const oldPersons = [...(oldIndex.persons || []), ...(oldIndex.legacyPersons || [])];
  const oldPersonIds = new Set(oldPersons.map((p) => p.id));

  const allFaces = (index.faces || []).filter(
    (face) => face.embedding && face.embedding.length === DIM,
  );
  if (allFaces.length === 0) {
    index.persons = [];
    restoreLinkedMedia(index.persons, oldPersons);
    return { ok: true };
  }

  // A pin whose target person didn't survive from the previous rebuild
  // (deletePerson, or a person that's since been merged away) is stale —
  // drop it and let the face fall back into normal clustering below,
  // rather than resurrecting a dead person or erroring.
  for (const face of allFaces) {
    if (face.pinnedPersonId && !oldPersonIds.has(face.pinnedPersonId)) {
      face.pinnedPersonId = null;
    }
  }

  // Pinned faces (reassignFace() above) never go to the clusterer at all —
  // that's the whole point: DBSCAN reclustering by embedding distance is
  // exactly what would otherwise silently undo a manual reassignment on
  // this very rescan. They're reattached to their pin after the normal
  // clustering pass below builds everyone else.
  const pinnedFaces = allFaces.filter((face) => face.pinnedPersonId);
  const faces = allFaces.filter((face) => !face.pinnedPersonId);
  const unpinnedOwnerIds = new Set(faces.map((face) => face.personId).filter(Boolean));
  const pinnedOwnerIds = new Set(pinnedFaces.map((face) => face.pinnedPersonId));
  const unpinnedMediaUrls = new Set(faces.map((face) => face.mediaUrl));
  // See mediaOverlapScore(): a pinned face's file can never resurface on
  // the clustering side, so it's excluded from every person's overlap
  // denominator below, not just the one it's pinned to — filtered by
  // matchExistingPerson() before it's ever asked to name a candidate.
  const pinnedMediaUrls = new Set(
    pinnedFaces.map((face) => normalizeMediaUrl(face.mediaUrl)).filter(Boolean),
  );

  const handleGroups = new Map(); // handle -> face[]
  for (const face of faces) {
    if (!face.sourceHandle) continue;
    if (!handleGroups.has(face.sourceHandle)) handleGroups.set(face.sourceHandle, []);
    handleGroups.get(face.sourceHandle).push(face);
  }

  // Handles merged into a single person via mergePerson() must land on that
  // same person here, or the merge silently un-merges itself on this very
  // rebuild — mergePerson() only moves personId, it can't retag every
  // merged face's own sourceHandle without breaking `sourceHandle` as "the
  // account that actually posted this video." Instead mergePerson() records
  // the merged-away handle(s) as `mergedHandleAliases` on the surviving
  // person; this map resolves every handle (identityHandle or alias) back
  // to its one owning old person id, same as identityHandle alone used to.
  const handleOwner = mapHandleOwners(oldPersons);
  // Group this rebuild's actual handles (the ones with faces right now) by
  // owner — several handles can resolve to one owner, but a handle with no
  // owner yet (never merged) is its own singleton group, keyed by itself.
  // Old-person ids (newId("person") — see above) never start with "@", so
  // reusing a handle string as the key for an unmatched group can't
  // collide with a real owner id below.
  const ownerGroups = new Map(); // owner id or handle -> handle[]
  for (const handle of handleGroups.keys()) {
    const key = handleOwner.get(handle) || handle;
    if (!ownerGroups.has(key)) ownerGroups.set(key, []);
    ownerGroups.get(key).push(handle);
  }

  // Clustering decides who someone is only for faces without a handle. For an
  // account it just helps pick the cover, so an account whose faces have not
  // changed keeps its cover and stays out of it: on the live library that is
  // about 800 faces to compare instead of 41,000 (RC-149). An account with
  // pinned faces gets its cover from recomputePersonFromFaces() below.
  const keptCovers = new Set();
  const coverCandidates = [];
  for (const [ownerKey, handles] of ownerGroups) {
    const groupFaces = handles.flatMap((handle) => handleGroups.get(handle));
    const owner = oldPersons.find((person) => person.id === ownerKey);
    if (owner && hasCurrentCover(owner, groupFaces)) keptCovers.add(ownerKey);
    else if (!pinnedOwnerIds.has(ownerKey)) coverCandidates.push(...groupFaces);
  }

  const clusterOptions = {
    eps: config.ROLLCALL_CLUSTER_EPSILON,
    minPoints: config.ROLLCALL_CLUSTER_MIN_POINTS,
  };
  const clusterMembers = (members) =>
    members.length
      ? faceSidecar.clusterFaces(members, clusterOptions)
      : { ok: true, clusters: [], noise: [] };
  // Separate calls: which accounts happen to need a cover must not change how
  // the faces without a handle fall into groups.
  const handleLessFaces = faces.filter((face) => !face.sourceHandle);
  const result = await clusterMembers(handleLessFaces);
  if (!result.ok) return { ok: false, error: result.error || 'cluster_failed' };
  const coverResult = await clusterMembers(coverCandidates);
  if (!coverResult.ok) return { ok: false, error: coverResult.error || 'cluster_failed' };

  const previousPersonIds = new Map(faces.map((face) => [face, face.personId]));
  for (const face of faces) face.personId = null;

  // DBSCAN noise (below ROLLCALL_CLUSTER_MIN_POINTS neighbors) used to just be
  // dropped here — a face detected on a media card with nobody to show for
  // it in the persons grid. The default min_points is 2, so this is the
  // common case for this app's actual workflow: one TikTok video, one
  // appearance of someone new. Treat each noise point as its own
  // singleton cluster instead of discarding it.
  const noiseClusters = (result.noise || []).map((idx) => ({
    memberIdxs: [idx],
    // matchExistingPerson() skips embedding-distance matching entirely
    // when cluster.centroid is falsy (falling back to media-URL overlap
    // only) — a singleton's own embedding is its centroid, so give it
    // one instead of leaving isolated faces unable to re-match an
    // existing person by embedding distance.
    centroid: handleLessFaces[idx]?.embedding || null,
    faceCount: 1,
  }));
  const clustersAndNoise = [...result.clusters, ...noiseClusters];

  // Handle-known faces bypass clustering-based identity entirely — see the
  // handle-boundary loop below. clusterOf records which DBSCAN cluster each
  // of their faces landed in, purely so that loop can pick a representative
  // cover crop (the largest same-looking sub-cluster within one handle's own
  // faces) instead of clustering ever being allowed to decide *whose* person
  // a handled face belongs to. Noise counts as a cluster of one.
  const clusterOf = new Map(); // face -> cluster index
  [
    ...coverResult.clusters.map(({ memberIdxs }) => memberIdxs),
    ...(coverResult.noise || []).map((idx) => [idx]),
  ].forEach((memberIdxs, clusterIdx) => {
    for (const idx of memberIdxs) clusterOf.set(coverCandidates[idx], clusterIdx);
  });

  // Deliberately NOT pre-claiming pinned targets here — a pin target's own
  // *other*, still-genuinely-clustered faces (e.g. Bob's own face, when
  // only some other face got manually reassigned onto Bob) must still be
  // free to re-match back onto that same person id below. The
  // reconciliation pass after this loop merges the pinned face in
  // afterward regardless of whether this loop found/recreated that person
  // or not, so there's no real conflict to guard against up front.
  const claimed = new Set();
  const persons = [];

  // Default names for newly-discovered (unmatched) persons must not repeat
  // across separate rebuilds — `persons.length + 1` reset to 1 every
  // buildIndex() run, so an unmatched cluster in one scan and an unrelated
  // unmatched cluster in a later scan could both land on the literal text
  // "Person 3" while a matched person from an even earlier scan kept that
  // exact name. Continue numbering from the highest "Person N" name that's
  // ever existed instead.
  let nextDefaultNumber = nextPersonNumber(oldPersons);

  // matchExistingPerson() below has no handle awareness — its embedding-
  // distance/media-overlap logic could otherwise still match a handle-less
  // cluster onto an old person that's already cleanly handle-keyed
  // (identityHandle set), re-contaminating it with a handle-less face
  // through the exact back door this whole rebuild is meant to close.
  // Handle-keyed old persons are only ever matched by the handle-group loop
  // below, so they're excluded from this candidate pool entirely. Keyed off
  // identityHandle rather than sourceHandles.length === 1 on purpose —
  // sourceHandles is recomputed from a person's *current* face set by
  // recomputePersonFromFaces() every time a face is pinned onto/off of
  // them, so a foreign-handle face manually moved onto a handle-owner would
  // otherwise push their sourceHandles to length 2 and knock them out of
  // both this exclusion AND the handle-group loop's own match below — losing
  // their identity on the very next rebuild. identityHandle is set by the
  // handle-group loop or a confirmed profile relink (lib/profileRecovery.js),
  // and never touched by pinning.
  // A wholly pinned person has no automatic cluster left to rematch. Its
  // merged centroid must not claim a genuinely new cluster's identity.
  const oldPersonsForClustering = oldPersons.filter(
    (p) =>
      !p.identityHandle &&
      (!pinnedOwnerIds.has(p.id) ||
        unpinnedOwnerIds.has(p.id) ||
        faceMediaUrls(p).some((url) => unpinnedMediaUrls.has(url))),
  );

  const ignoredPairs = new Set(oldIndex.ignoredDuplicatePairs || []);
  const separated = clustersAndNoise.flatMap((cluster) =>
    keepPeopleApart(cluster, handleLessFaces, {
      persons: oldPersonsForClustering,
      previousPersonIds,
      ignoredPairs,
    }),
  );
  // Those first, so that no other cluster can claim their person before them.
  separated.sort((a, b) => Boolean(b.ownerId) - Boolean(a.ownerId));

  for (const cluster of separated) {
    const clusterFaces = cluster.memberIdxs.map((idx) => handleLessFaces[idx]).filter(Boolean);
    if (!clusterFaces.length) continue;

    const matched =
      matchExistingPerson(
        oldPersonsForClustering,
        cluster,
        clusterFaces,
        claimed,
        pinnedMediaUrls,
        previousPersonIds,
      ) || matchLinkedPerson(oldPersonsForClustering, clusterFaces, allFaces, claimed);
    if (matched?.id) claimed.add(matched.id);

    const id = matched?.id || newId('person');
    const mediaUrls = Array.from(
      new Set(clusterFaces.map((face) => face.mediaUrl).filter(Boolean)),
    );
    const center =
      cluster.centroid ||
      centroid(
        clusterFaces.map((face) => face.embedding),
        clusterFaces.map((face) => face.qualityScore),
      );

    for (const face of clusterFaces) face.personId = id;

    // nameSource is the explicit, persisted record of whether a name
    // was auto-generated or user-given — renamePerson() sets it to
    // 'custom'. Only used to decide dedup eligibility below (never
    // matched against name *text*, so a user who deliberately renames
    // someone to the literal string "Person 5" is never treated as a
    // default name). oldIndex.persons predating this field has no
    // nameSource at all: infer it once here from the old name-pattern
    // heuristic this replaces, then it's persisted (via saveIndex's
    // `...person` spread) and never re-inferred from text again.
    const nameSource =
      matched?.nameSource ||
      (matched && /^Person \d+$/.test(matched.name || '') ? 'default' : 'custom');

    // clusterFaces is handle-less by construction (handled faces are never
    // clustered with them) — so there's no handle to default this person's
    // name to, and sourceHandles is always empty. Both were only ever
    // meaningful pre-handle-boundary, when a cluster could still carry a
    // single consistent handle; kept as an explicit empty value (not
    // omitted) so a handle-less person's record shape matches a
    // handle-keyed one below.
    const person = {
      id,
      name: matched?.name || `Person ${nextDefaultNumber++}`,
      nameSource: matched ? nameSource : 'default',
      faceUrl: copyBestCrop(
        id,
        clusterFaces,
        matched?.pinnedCoverFaceId &&
          clusterFaces.find((face) => face.id === matched.pinnedCoverFaceId),
      ),
      mediaUrls,
      centroid: center,
      faceCount: cluster.faceCount || clusterFaces.length,
      identityHandle: null,
      jid: matched?.jid || null,
      lookShare: computeLookShare(clusterFaces),
      sourceHandles: [],
      // Carried forward from the matched old person (see setFaceCover()) —
      // a manual cover pick must survive every rescan, same as pinnedPersonId.
      pinnedCoverFaceId: matched?.pinnedCoverFaceId || null,
      // Carried forward even when none of this person's absorbed handles
      // have any faces this round (see the handle-group loop below) — an
      // account merged into a handle-less person shouldn't lose that record
      // just because it posted nothing new this scan.
      mergedHandleAliases: matched?.mergedHandleAliases || [],
      qualityReviewedAt: matched?.qualityReviewedAt || null,
    };
    persons.push(person);
  }

  for (const [ownerKey, handles] of ownerGroups) {
    const groupFaces = handles.flatMap((h) => handleGroups.get(h));
    // Not gated on `claimed` (unlike the embedding/overlap-based clustering
    // loop above, which needs it to stop two unrelated new clusters from
    // both claiming the same fuzzy match) — ownerKey is an exact id looked
    // up via handleOwner, so there's no ambiguity to guard against. Gating
    // on claimed here would actively break the merged-into-a-handle-less-
    // person case: the clustering loop above already claims this same id
    // for that person's own non-alias faces, which would otherwise force
    // this handle's faces onto a brand new id instead of merging in below.
    const matched = oldPersons.find((p) => p.id === ownerKey);
    if (matched) claimed.add(matched.id);

    const id = matched?.id || newId('person');
    // The account's own handle, never overwritten by whichever alias
    // happens to be iterating this rebuild — a confirmed profile relink
    // (lib/profileRecovery.js) can change matched.identityHandle, and keeps
    // the old handle as an alias.
    const identityHandle = matched?.identityHandle || handles[0];
    const mediaUrls = Array.from(new Set(groupFaces.map((face) => face.mediaUrl).filter(Boolean)));
    const center = centroid(
      groupFaces.map((face) => face.embedding),
      groupFaces.map((face) => face.qualityScore),
    );
    for (const face of groupFaces) face.personId = id;

    // A person merged into (mergePerson()) while handle-less already has an
    // entry from the clustering loop above, built from their own genuinely-
    // clustered faces — this handle's faces (mergedHandleAliases resolved
    // ownerKey to that same id) belong to them too, not a second, duplicate
    // person object under the same id. Fold in rather than push.
    const existing = persons.find((p) => p.id === id);
    if (existing) {
      existing.mediaUrls = Array.from(new Set([...(existing.mediaUrls || []), ...mediaUrls]));
      existing.sourceHandles = Array.from(
        new Set([...(existing.sourceHandles || []), ...handles]),
      ).sort();
      existing.mergedHandleAliases = Array.from(
        new Set([
          ...(existing.mergedHandleAliases || []),
          ...handles.filter((h) => h !== identityHandle),
        ]),
      );
      if (!existing.identityHandle) existing.identityHandle = identityHandle;
      recomputePersonFromFaces(
        existing,
        faces.filter((face) => face.personId === id),
      );
      continue;
    }

    const nameSource =
      matched?.nameSource ||
      (matched && /^Person \d+$/.test(matched.name || '') ? 'default' : 'custom');

    // Cover crop prefers the largest DBSCAN sub-cluster within this
    // handle's own faces over a flat highest-quality-score pick across all
    // of them — a duet partner or a background stranger in one great frame
    // can out-score the account owner's own more-frequent face otherwise.
    // Falls back to every one of the handle's faces when none of them
    // were clustered (see keptCovers and coverCandidates above).
    const subClusters = new Map(); // cluster index -> face[]
    for (const face of groupFaces) {
      const clusterIdx = clusterOf.get(face);
      if (clusterIdx === undefined) continue;
      if (!subClusters.has(clusterIdx)) subClusters.set(clusterIdx, []);
      subClusters.get(clusterIdx).push(face);
    }
    let largestSubCluster = null;
    for (const subClusterFaces of subClusters.values()) {
      if (!largestSubCluster || subClusterFaces.length > largestSubCluster.length) {
        largestSubCluster = subClusterFaces;
      }
    }
    const coverFaces = largestSubCluster || groupFaces;

    const person = {
      id,
      name: matched?.name || identityHandle,
      nameSource: matched ? nameSource : 'default',
      faceUrl: keptCovers.has(ownerKey)
        ? matched.faceUrl
        : copyBestCrop(
            id,
            coverFaces,
            matched?.pinnedCoverFaceId &&
              groupFaces.find((face) => face.id === matched.pinnedCoverFaceId),
          ),
      mediaUrls,
      centroid: center,
      faceCount: groupFaces.length,
      pinnedCoverFaceId: matched?.pinnedCoverFaceId || null,
      // Set once here, never touched by recomputePersonFromFaces() (called
      // whenever a face is pinned onto/off of this person) — see the
      // oldPersonsForClustering comment above for why this has to be a
      // separate field from sourceHandles rather than just reading
      // sourceHandles[0].
      identityHandle,
      // Handles merged into this person (mergePerson()) whose faces still
      // carry their own original sourceHandle — carried forward from the
      // matched old person even for an alias with zero faces this round
      // (e.g. that account posted nothing new this scan), unioned with any
      // of this round's own handles besides identityHandle itself (covers a
      // handle merged in since the last rebuild, not yet reflected here).
      mergedHandleAliases: Array.from(
        new Set([
          ...(matched?.mergedHandleAliases || []),
          ...handles.filter((h) => h !== identityHandle),
        ]),
      ),
      jid: matched?.jid || null,
      lookShare:
        (keptCovers.has(ownerKey) ? matched.lookShare : null) ?? computeLookShare(groupFaces),
      sourceHandles: [...handles].sort(),
      qualityReviewedAt: matched?.qualityReviewedAt || null,
    };
    persons.push(person);
  }

  // Reattach pinned faces to their manual target now that normal
  // clustering above has built everyone else. Each pinned face's
  // personId already points at its pin (set by reassignFace()) and was
  // never touched by the `faces` reset above (that only ran over the
  // unpinned subset) — this just makes sure the *person* record's
  // aggregate stats (mediaUrls/centroid/faceCount/confidence/faceUrl)
  // reflect its full final face set, pinned and clustered faces alike.
  const pinnedTargetIds = new Set(pinnedFaces.map((face) => face.pinnedPersonId));
  for (const targetId of pinnedTargetIds) {
    const fullFaces = allFaces.filter((face) => face.personId === targetId);
    let person = persons.find((item) => item.id === targetId);
    if (person) {
      person.mediaUrls = Array.from(
        new Set(fullFaces.map((face) => face.mediaUrl).filter(Boolean)),
      );
      recomputePersonFromFaces(person, fullFaces);
    } else {
      // Every one of this person's faces got reassigned to them (none
      // came out of this rebuild's own clustering or handle grouping) —
      // reconstruct their record from the old index rather than losing
      // their name/jid/identityHandle.
      const old = oldPersons.find((item) => item.id === targetId);
      person = {
        id: targetId,
        name: old?.name || `Person ${nextDefaultNumber++}`,
        nameSource: old?.nameSource || 'custom',
        mediaUrls: Array.from(new Set(fullFaces.map((face) => face.mediaUrl).filter(Boolean))),
        identityHandle: old?.identityHandle || null,
        jid: old?.jid || null,
        pinnedCoverFaceId: old?.pinnedCoverFaceId || null,
        mergedHandleAliases: old?.mergedHandleAliases || [],
        qualityReviewedAt: old?.qualityReviewedAt || null,
      };
      recomputePersonFromFaces(person, fullFaces);
      persons.push(person);
    }
  }

  restoreLinkedMedia(persons, oldPersons);

  // Self-heal *default-named* duplicates that were already baked into the
  // old index by the collision this fixes above (a matched person carries
  // its name forward verbatim regardless of what this rebuild computes, so
  // two distinct persons could enter here already sharing one). Driven by
  // nameSource, not name text — never renames an intentional user-given
  // name, even the literal string "Person 5". A custom name still claims
  // its text (seeded into claimedNames below) so a default person can't
  // collide with it either — only defaults ever get bumped.
  const claimedNames = new Set();
  for (const person of persons) {
    if (person.nameSource !== 'default') {
      claimedNames.add(person.name);
      continue;
    }
    if (!claimedNames.has(person.name)) {
      claimedNames.add(person.name);
      continue;
    }
    let renamed = `Person ${nextDefaultNumber++}`;
    while (claimedNames.has(renamed)) renamed = `Person ${nextDefaultNumber++}`;
    person.name = renamed;
    claimedNames.add(renamed);
  }

  index.persons = persons;
  return { ok: true, noise: result.noise };
}

function isOnDisk(mediaUrl) {
  const absPath = mediaUrlToPath(mediaUrl);
  return Boolean(absPath) && fs.existsSync(absPath);
}

function eligibleFiles(allMediaFiles, indexed) {
  return (Array.isArray(allMediaFiles) ? allMediaFiles : []).filter((file) => {
    const mediaUrl = normalizeMediaUrl(file?.url);
    if (!mediaUrl) return false;
    if (!IMAGE_TYPES.has(file.type) && !(config.ROLLCALL_SCAN_VIDEO && VIDEO_TYPES.has(file.type)))
      return false;
    const rel = mediaUrl.slice('/media-files/'.length);
    return !indexed.has(mediaHash(rel));
  });
}

// Drops index entries whose media file no longer exists on disk. A scan
// awaits the sidecar for minutes between reading the index and writing it
// back, so a file deleted in that window (via deleteMediaFile, or by hand in
// ROLLCALL_MEDIA_DIR) would otherwise be resurrected by the write — including
// faces just detected from it moments before it vanished. Also self-heals an
// index that already references files someone removed outside this package.
// Returns whether it changed anything, so the caller knows a scan that
// detected nothing still has something worth writing back.
// `eligible`, when given, limits pruning to those URLs; every other reference is kept.
function pruneMissingMedia(working, eligible) {
  const alive = new Map(); // mediaUrl -> boolean, one statSync per distinct file
  const exists = (mediaUrl) => {
    if (alive.has(mediaUrl)) return alive.get(mediaUrl);
    if (eligible && !eligible.has(mediaUrl)) return true;
    const absPath = mediaUrlToPath(mediaUrl);
    const ok = Boolean(absPath) && fs.existsSync(absPath);
    alive.set(mediaUrl, ok);
    return ok;
  };

  const faceCountBefore = (working.faces || []).length;
  working.faces = (working.faces || []).filter((face) => exists(face.mediaUrl));
  let pruned = working.faces.length !== faceCountBefore;

  const keptUrls = [];
  const droppedHashes = new Set();
  for (const mediaUrl of working.indexedUrls || []) {
    if (exists(mediaUrl)) {
      keptUrls.push(mediaUrl);
      continue;
    }
    droppedHashes.add(mediaHash(mediaUrl.slice('/media-files/'.length)));
  }
  if (keptUrls.length !== (working.indexedUrls || []).length) pruned = true;
  working.indexedUrls = keptUrls;
  // Only prunes hashes whose URL we know (indexedUrls). A legacy entry with
  // no recorded URL can't be reverse-mapped from its hash — it stays until
  // the backfill above gives it one.
  if (droppedHashes.size) {
    working.indexed = (working.indexed || []).filter((hash) => !droppedHashes.has(hash));
  }

  // rebuildPersons() regenerates mediaUrls from the surviving faces, but it
  // only runs when this scan actually detected something — a scan that just
  // prunes would otherwise leave persons pointing at files that are gone.
  // Same shape as deleteMediaFile's cleanup: a person with no faces left
  // goes away entirely, crop file included.
  const survivors = [];
  for (const person of working.persons || []) {
    // exists(), not a lookup in `alive` — a person can reference a file
    // nothing else does (a legacy index with no indexedUrls entry, whose
    // face for it loadIndex dropped for a malformed embedding), and that
    // URL has never been probed at this point. Reading the memo directly
    // would see `undefined` and keep it, dead file and all.
    const mediaUrls = (person.mediaUrls || []).filter((url) => exists(url));
    const linked = linkedMediaUrls(person).filter((url) => exists(url));
    if (mediaUrls.length === (person.mediaUrls || []).length) {
      survivors.push(person);
      continue;
    }
    // Set here, not from a persons-length comparison at the end: a person
    // that survives with a shortened mediaUrls list is a change too, and
    // it's the only change a URL-only prune produces — buildIndex skips
    // saveIndex entirely if nothing reports as pruned.
    pruned = true;
    const remainingFaces = working.faces.filter((face) => face.personId === person.id);
    if (!remainingFaces.length) {
      try {
        const faceFile = path.join(FACES_DIR, `${person.id}.jpg`);
        if (fs.existsSync(faceFile)) fs.unlinkSync(faceFile);
      } catch {
        // best-effort — a leftover crop is clutter, not a reason to
        // abandon the prune
      }
      if (linked.length) survivors.push(personWithoutFaces(person, linked));
      continue;
    }
    survivors.push({
      ...person,
      mediaUrls,
      ...(person.linkedMediaUrls && { linkedMediaUrls: linked }),
      faceCount: remainingFaces.length,
    });
  }
  working.persons = survivors;
  return pruned;
}

/**
 * Detect faces across `allMediaFiles` and rewrite the person index.
 *
 * Returns an outcome the caller can act on, rather than leaving them to
 * guess from `status`:
 *   { ok: false, busy: true }                — a scan was already running,
 *                                              nothing was done.
 *   { ok: false, error, retryable: true }    — the run failed outright
 *                                              (sidecar down, cluster call
 *                                              failed); the batch is worth
 *                                              retrying.
 *   { ok: true, indexed, skipped, retryable} — the run completed. `skipped`
 *                                              lists per-file failures;
 *                                              `retryable` is true only if
 *                                              at least one of them was
 *                                              transient. A permanently
 *                                              rejected file (corrupt image)
 *                                              is a *successful* run — it is
 *                                              recorded as processed and
 *                                              retrying achieves nothing.
 */
function indexAssignmentStamp(index) {
  return JSON.stringify({
    needsRebuild: Boolean(index.needsRebuild),
    faces: (index.faces || []).map((face) => [
      face.id,
      face.personId,
      face.pinnedPersonId,
      face.keptPersonId,
    ]),
    persons: [...(index.persons || []), ...(index.legacyPersons || [])].map((person) => [
      person.id,
      person.name,
      person.nameSource,
      person.jid,
      person.identityHandle,
      person.mergedHandleAliases,
      person.pinnedCoverFaceId,
      person.linkedMediaUrls,
    ]),
  });
}

async function buildIndex(allMediaFiles) {
  if (status.running) return { ok: false, busy: true };
  status.running = true;
  status.error = null;
  status.done = 0;
  status.clusterRetries = 0;
  status.total = Array.isArray(allMediaFiles) ? allMediaFiles.length : 0;
  status.phase = 'health';

  try {
    const health = await faceSidecar.health();
    status.sidecar = health.ok ? 'ready' : 'unreachable';
    if (!health.ok) throw new Error(`Sidecar unreachable: ${health.error}`);

    // Only used to decide what still needs scanning. The index this run
    // writes back is re-read from disk at commit time below, so anything
    // the user changes while detection is in flight survives. No fields, as
    // the lists of indexed files always come along and reading every face
    // takes seconds in a large library.
    const snapshot = loadIndex([]);
    const startedFresh = Boolean(snapshot.needsRebuild);
    // Starting over replaces everyone with the people in this run's files, so
    // it takes a scan of the whole library. A download on its own would leave
    // only the people in that download.
    const previous = startedFresh ? sqliteStore.readFaceIndex(['faces']) : null;
    if (previous) {
      const given = new Set(
        (Array.isArray(allMediaFiles) ? allMediaFiles : []).map((file) =>
          normalizeMediaUrl(file?.url),
        ),
      );
      const known = [...(previous.indexedUrls || []), ...previous.faces.map((f) => f.mediaUrl)];
      if (known.map(normalizeMediaUrl).some((url) => url && !given.has(url) && isOnDisk(url)))
        throw new Error('The face index is from an older version. Scan the whole library first.');
    }
    const indexed = new Set(startedFresh ? [] : snapshot.indexed || []);
    const indexedUrls = new Set(startedFresh ? [] : snapshot.indexedUrls || []);

    // Backfill indexedUrls for files that were indexed before that field
    // existed (an index.json from an earlier version of this package) —
    // cross-reference allMediaFiles against the hash Set. Without this,
    // those entries would never get a URL recorded: eligibleFiles()
    // (right below) skips anything already in `indexed`, so they'd
    // never get reprocessed to pick this up naturally on their own.
    const newIndexedUrls = new Set();
    for (const file of Array.isArray(allMediaFiles) ? allMediaFiles : []) {
      const mediaUrl = normalizeMediaUrl(file?.url);
      if (!mediaUrl || indexedUrls.has(mediaUrl)) continue;
      const rel = mediaUrl.slice('/media-files/'.length);
      if (indexed.has(mediaHash(rel))) newIndexedUrls.add(mediaUrl);
    }
    const backfilled = newIndexedUrls.size > 0;

    const toProcess = eligibleFiles(allMediaFiles, indexed);
    status.total = toProcess.length;
    status.phase = 'detect';

    const newFaces = [];
    const newIndexedHashes = new Set();
    const skipped = [];

    for (const file of toProcess) {
      const result = await indexFile(file);
      if (!result.ok) {
        // One unreadable/undecodable file (corrupt, wrong extension,
        // truncated download, ...) used to abort the entire batch —
        // everything after it in `toProcess` silently never got
        // scanned. Skip it instead and keep going — but only mark it
        // processed (excluded from future scans) when the failure is
        // permanent (this specific file was rejected). A transient
        // failure (sidecar unreachable, timed out, ...) leaves it
        // eligible so the next scan actually retries it, instead of
        // writing it off forever over what might be a momentary blip.
        const reason = result.error || 'detect_failed';
        logger.error(`[rollcallIndexer] skipping ${file.url}: ${reason}`);
        status.error = result.transient
          ? `Will retry next scan — ${file.url}: ${reason}`
          : `Skipped ${file.url}: ${reason}`;

        const skippedUrl = normalizeMediaUrl(file.url);
        skipped.push({
          url: skippedUrl || String(file.url),
          reason,
          transient: Boolean(result.transient),
        });

        if (!result.transient && skippedUrl) {
          newIndexedHashes.add(mediaHash(skippedUrl.slice('/media-files/'.length)));
          newIndexedUrls.add(skippedUrl);
        }
        status.done++;
        continue;
      }

      newFaces.push(...result.faces);

      const mediaUrl = normalizeMediaUrl(file.url);
      newIndexedHashes.add(mediaHash(mediaUrl.slice('/media-files/'.length)));
      newIndexedUrls.add(mediaUrl);
      status.done++;
    }

    // Files that could not be read this time are retried, but starting over
    // now would drop the people in them until then.
    if (previous) {
      const unread = new Set(skipped.filter((item) => item.transient).map((item) => item.url));
      if (previous.faces.some((face) => unread.has(face.mediaUrl) && isOnDisk(face.mediaUrl)))
        throw new Error('Could not read every file, so the old face index was kept.');
    }

    // Commit: re-read whatever is on disk *now* and merge this run's
    // additions into it, rather than writing back the copy loaded before
    // detection started. Renames, merges and deletions the user made
    // while this scan was running are in that fresh read, so they are
    // carried forward instead of being overwritten.
    let current = loadIndex();
    let working;
    let pruned;
    let corrected;
    let dropped;
    const detectedAny = newFaces.length > 0;
    const processedAny = backfilled || newIndexedHashes.size > 0 || skipped.length > 0;
    let retries = 0;
    while (true) {
      status.clusterRetries = retries;
      const beforeCuration = indexAssignmentStamp(current);
      const startingOver = startedFresh || current.needsRebuild;
      const previousFaces = startingOver
        ? sqliteStore.readFaceIndex(['faces'])?.faces || []
        : current.faces || [];
      corrected = faceCorrections.applyCorrections(newFaces, startingOver ? previousFaces : [], [
        ...(current.persons || []),
        ...(current.legacyPersons || []),
      ]);
      working = emptyIndex({
        indexed: startingOver ? [] : [...(current.indexed || [])],
        indexedUrls: startingOver ? [] : [...(current.indexedUrls || [])],
        faces: startingOver ? [] : [...(current.faces || [])],
        persons: startingOver ? [] : [...(current.persons || [])],
        // Not gated on startingOver like the face-detection state above —
        // favorites aren't derived from detection, so even a full rebuild
        // (needsRebuild/version bump) shouldn't wipe them. Without this,
        // emptyIndex()'s default (favorites: []) silently cleared every
        // favorite on every single scan.
        favorites: [...(current.favorites || [])],
        // Same reasoning as favorites above — person-level favorites aren't
        // derived from detection either, so a full rebuild shouldn't wipe
        // them (pruned against surviving person ids below instead, once
        // rebuildPersons() has decided the final set).
        favoritePersons: [...(current.favoritePersons || [])],
        // Collections are curation rather than derived face state, so a
        // background index rebuild must not discard saved Library queries.
        savedCollections: [...(current.savedCollections || [])],
        // Review decisions are curation too. Keep them independent of the
        // derived face/person state so an index run cannot resurrect dismissed
        // duplicate suggestions.
        ignoredDuplicatePairs: [...(current.ignoredDuplicatePairs || [])],
        lastIndexed: current.lastIndexed || null,
      });

      working.faces.push(...corrected.faces);
      working.indexed = Array.from(new Set([...working.indexed, ...newIndexedHashes]));
      working.indexedUrls = Array.from(new Set([...working.indexedUrls, ...newIndexedUrls]));
      if (newIndexedHashes.size) working.lastIndexed = Math.floor(Date.now() / 1000);

      pruned = pruneMissingMedia(working);
      const keptIds = new Set(working.faces.map((face) => face.id));
      dropped = previousFaces.filter(
        (face) => !keptIds.has(face.id) && !corrected.found.has(face.id),
      );

      if (working.faces.length && (detectedAny || startingOver)) {
        status.phase = 'cluster';
        // `current`, not the pre-scan snapshot: person names/jids the
        // user edited mid-scan are what a re-matched cluster inherits.
        const clustered = await rebuildPersons(working, current);
        if (!clustered.ok) throw new Error(`Cluster failed: ${clustered.error}`);
      } else if (!working.faces.length) {
        working.persons = [];
        restoreLinkedMedia(working.persons, [
          ...(current.persons || []),
          ...(current.legacyPersons || []),
        ]);
      }

      // Clustering awaits the sidecar. A merge/reassignment/rename can commit
      // while it runs. Rebuild from that latest state, with this run's new
      // detections, rather than saving assignments based on an obsolete read.
      const latest = loadIndex();
      if (beforeCuration === indexAssignmentStamp(latest)) break;
      if (++retries > 3)
        throw new Error(
          'Assignments kept changing during clustering. Scan stopped without overwriting edits; retry when editing is finished.',
        );
      current = latest;
    }

    // No await between here and the save, so nothing can change in between.
    const surplus = limitFaces(working);

    if (processedAny || detectedAny || pruned || surplus.length) {
      // `current` was read before the (possibly minutes-long) detect/cluster
      // phase above, which awaits the sidecar repeatedly — a toggleFavorite()
      // during that window would otherwise get silently overwritten by this
      // save, since it landed after `current.favorites` was captured but
      // before this write. loadIndex()/saveIndex() are both synchronous, so
      // re-reading right here (no await between this line and the write
      // below) is enough to close the gap without an actual lock.
      const curation = loadIndex(['favorites', 'favoritePersons', 'savedCollections']);
      working.favorites = curation.favorites || [];
      // Same race-closing re-read as favorites above, plus pruned against
      // the final surviving person ids — a rebuild/re-split can retire a
      // person id entirely (see scripts/resplit-persons.js), and a stale
      // reference here would just silently never show as favorited again
      // rather than erroring, so it's worth dropping outright.
      const survivingPersonIds = new Set((working.persons || []).map((p) => p.id));
      working.favoritePersons = (curation.favoritePersons || []).filter((id) =>
        survivingPersonIds.has(id),
      );
      // Saved collections get the same re-read: a create or delete during
      // the detect phase would otherwise be reverted by the start snapshot.
      working.savedCollections = curation.savedCollections || [];
      // Keep "Keep separate" decisions made while detection or clustering
      // was in flight. They are durable review state, not scan output.
      working.ignoredDuplicatePairs = curation.ignoredDuplicatePairs || [];
      // A review click during clustering must win over the earlier person snapshot.
      const latestPersons = new Map(
        loadIndex(['persons']).persons.map((person) => [person.id, person]),
      );
      for (const person of working.persons) {
        if (latestPersons.has(person.id)) {
          person.qualityReviewedAt = latestPersons.get(person.id).qualityReviewedAt || null;
        }
      }
      sqliteStore.transaction(() => {
        faceCorrections.forgetFaces(corrected.found);
        faceCorrections.rememberDropped(dropped, [
          ...(current.persons || []),
          ...(current.legacyPersons || []),
        ]);
        faceCorrections.rememberDropped(surplus, working.persons);
        saveIndex(working);
      });
      for (const face of corrected.rejected) removeCrop(face);
      removeDroppedPictures(surplus);
    }
    vaultStore.markIndexed(working.indexedUrls);

    return {
      ok: true,
      indexed: newIndexedHashes.size,
      skipped,
      retryable: skipped.some((item) => item.transient),
    };
  } catch (err) {
    status.error = err.message;
    logger.error(`[rollcallIndexer] ${err.message}`);
    return { ok: false, error: err.message, retryable: true };
  } finally {
    status.phase = 'idle';
    status.running = false;
  }
}

/** How many faces of a person were found, including those that were not kept. */
function faceTotal(person) {
  return person.faceCount
    ? person.faceCount + (person.droppedFaces || 0)
    : faceMediaUrls(person).length;
}

function getPersons() {
  const index = loadIndex(['persons', 'favoritePersons']);
  const favoritePersons = new Set(index.favoritePersons || []);
  return (index.persons || []).map((person) => ({
    id: person.id,
    name: person.name,
    slug: sqliteStore.getPersonSlug(person.id) ?? undefined,
    faceUrl: person.faceUrl,
    mediaUrls: person.mediaUrls || [],
    count: faceTotal(person),
    jid: person.jid || null,
    confidence: typeof person.lookShare === 'number' ? person.lookShare : null,
    sourceHandles: person.sourceHandles || [],
    favorite: favoritePersons.has(person.id),
    qualityReviewedAt: person.qualityReviewedAt || null,
    ...(linkedMediaUrls(person).length && { hasLinkedMedia: true }),
    // Keep the inbox's definition tied to the persisted provenance of the
    // name, not its display text: a person intentionally renamed to
    // "Person 5" is known, while an old index with no provenance falls
    // back to the legacy generated-name convention. A known handle is an
    // identity in its own right (handle-first identity), and handle-keyed
    // people are created with nameSource 'default' (their name is just the
    // handle), so only people with no handle at all can be unidentified.
    isUnidentified: isUnidentifiedPerson(person),
  }));
}

function setPersonQualityReviewed(id, reviewed) {
  const index = loadIndex(['persons'], id);
  const person = index.persons.find((item) => item.id === id);
  if (!person) return false;
  return sqliteStore.updateFaceIndexEntity('persons', id, (entry) => {
    entry.qualityReviewedAt = reviewed ? Math.floor(Date.now() / 1000) : null;
  });
}

function getFaceCoverage() {
  const index = loadIndex(['persons']);
  // An index that needs a rebuild has no usable faces, as in loadIndex().
  const faceUrls = index.needsRebuild ? [] : sqliteStore.listFaceMediaUrls();
  const detectedUrls = new Set(faceUrls.map(normalizeMediaUrl).filter(Boolean));
  for (const person of index.persons)
    for (const url of droppedFaceUrls(person)) detectedUrls.add(url);
  return {
    indexed: Array.from(new Set(index.indexedUrls || [])),
    detected: Array.from(detectedUrls),
  };
}

// Include each video's detection timestamp so album thumbnails can render
// the same frame that produced its face coordinates.
function getAlbumFaces() {
  const result = Object.create(null);
  // An index that needs a rebuild has no usable faces, as in loadIndex().
  if (loadIndex([]).needsRebuild) return result;
  for (const face of sqliteStore.listFaceBoxes()) {
    const mediaUrl = normalizeMediaUrl(face.mediaUrl);
    // loadFaces() drops a face without a full embedding, so drop it here too.
    if (!mediaUrl || face.embeddingLength !== DIM) continue;
    (result[mediaUrl] ||= []).push({
      x: face.x,
      y: face.y,
      w: face.w,
      h: face.h,
      score: face.score,
      qualityScore: face.qualityScore ?? undefined,
      frameSec: face.frameSec ?? null,
    });
  }
  return result;
}

// Safety cap on comparing everyone with everyone, which happens once per start
// (see findNearPairs()): 0.2 s for 1,293 people on Heimdal and 3.4 s for 5,000.
const DUPLICATE_SUGGESTION_MAX_PERSONS = 5000;
const DUPLICATE_SUGGESTION_LIMIT = 15;
// Matches below this floor have proven too noisy to be useful review
// candidates. Apply it before the result limit so weak pairs cannot crowd
// stronger suggestions out of the queue. With the default epsilon it is a
// lookDistance() of 0.9, which no two different accounts reached (RC-150).
const DUPLICATE_SUGGESTION_MIN_CONFIDENCE = 0.54;

// Whether two centroids are within `limitSq` (a squared distance). Four sums
// at a time and an early way out, because this runs once per pair of people.
function isNear(a, b, limitSq) {
  let sum = 0;
  for (let start = 0; start < DIM; start += 64) {
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    for (let i = start; i < start + 64; i += 4) {
      const d0 = a[i] - b[i];
      const d1 = a[i + 1] - b[i + 1];
      const d2 = a[i + 2] - b[i + 2];
      const d3 = a[i + 3] - b[i + 3];
      s0 += d0 * d0;
      s1 += d1 * d1;
      s2 += d2 * d2;
      s3 += d3 * d3;
    }
    sum += s0 + s1 + s2 + s3;
    if (sum > limitSq) return false;
  }
  return true;
}

function isSame(a, b) {
  for (let i = 0; i < DIM; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Everyone compared so far: person id -> { vector, near }, where `near` holds
// the ids of the people close to them. Only people whose centroid changed are
// compared again, which adds about 10 ms to loading them. The sidebar's count
// asks for these suggestions whenever the database has changed (RC-168).
let nearPeople = { limit: null, byId: new Map() };

/** Pairs of `persons` whose centroids are within `limit`, in list order. */
function findNearPairs(persons, limit) {
  if (nearPeople.limit !== limit) nearPeople = { limit, byId: new Map() };
  const { byId } = nearPeople;
  const position = new Map(persons.map((person, i) => [person.id, i]));
  const forget = (id) => {
    for (const other of byId.get(id).near) byId.get(other).near.delete(id);
    byId.delete(id);
  };
  for (const id of [...byId.keys()]) if (!position.has(id)) forget(id);

  // A hair over the limit, so rounding can't lose a pair; the caller applies
  // the exact limit.
  const limitSq = limit * limit * (1 + 1e-9);
  for (const { id, centroid: average } of persons) {
    const vector = toUnitLength(average);
    const known = byId.get(id);
    if (known && isSame(known.vector, vector)) continue;
    if (known) forget(id);
    const entry = { vector, near: new Set() };
    for (const [otherId, other] of byId) {
      if (!isNear(entry.vector, other.vector, limitSq)) continue;
      entry.near.add(otherId);
      other.near.add(id);
    }
    byId.set(id, entry);
  }

  const pairs = [];
  persons.forEach((person, i) => {
    const later = [...byId.get(person.id).near].map((id) => position.get(id)).filter((j) => j > i);
    for (const j of later.sort((a, b) => a - b)) pairs.push([person, persons[j]]);
  });
  return pairs;
}

/**
 * Flags pairs of *different* persons (different handles, or a handle-less
 * person next to a handled one) whose face centroids sit close enough that
 * they're plausibly the same real person — a nudge toward the existing
 * manual "Merge into…" action, never an automatic merge (see this file's
 * handle-first identity model: two handles being the same person is always
 * a human call). Maps distance to confidence with the same
 * ROLLCALL_CLUSTER_EPSILON this file already tunes intra-cluster grouping
 * with, since "how close is close enough" is the same question here, just
 * across persons instead of within one cluster's own faces. People in `hidden` are left out before the limit,
 * so they can't crowd out matches the caller may see.
 */
function getDuplicatePersonSuggestions({ hidden = new Set() } = {}) {
  const index = loadIndex(['persons']);
  const ignored = new Set(index.ignoredDuplicatePairs || []);
  const persons = (index.persons || []).filter((p) => p.centroid?.length === DIM);
  if (persons.length < 2 || persons.length > DUPLICATE_SUGGESTION_MAX_PERSONS) {
    return { suggestions: [], capped: persons.length > DUPLICATE_SUGGESTION_MAX_PERSONS };
  }

  const eps = Number(config.ROLLCALL_CLUSTER_EPSILON || 1.05);
  const pairs = [];
  const limit = eps * 2 * (1 - DUPLICATE_SUGGESTION_MIN_CONFIDENCE);
  for (const [personA, personB] of findNearPairs(persons, limit)) {
    if (hidden.has(personA.id) || hidden.has(personB.id)) continue;
    if (ignored.has([personA.id, personB.id].sort().join(':'))) continue;
    const distance = lookDistance(personA.centroid, personB.centroid);
    const confidence = Math.max(0, Math.min(1, 1 - distance / (eps * 2)));
    if (confidence < DUPLICATE_SUGGESTION_MIN_CONFIDENCE) continue;
    pairs.push({
      personA: toSuggestionPerson(personA),
      personB: toSuggestionPerson(personB),
      distance,
      confidence,
    });
  }
  pairs.sort((a, b) => a.distance - b.distance);
  return { suggestions: pairs.slice(0, DUPLICATE_SUGGESTION_LIMIT), capped: false };
}

const MERGE_SUGGESTION_LIMIT = 5;

/**
 * The people who look most like one person: a shortlist for that person's
 * "Merge into…" picker. Same distance, confidence floor and dismissed pairs
 * as getDuplicatePersonSuggestions(), but it compares one person against
 * the rest, so it stays cheap past that scan's person cap. Only suggests;
 * merging stays a manual choice.
 */
function getMergeSuggestions(personId, { limit = MERGE_SUGGESTION_LIMIT } = {}) {
  const index = loadIndex(['persons']);
  const persons = index.persons || [];
  const source = persons.find((person) => person.id === personId);
  if (!source?.centroid) return [];
  const ignored = new Set(index.ignoredDuplicatePairs || []);
  const eps = Number(config.ROLLCALL_CLUSTER_EPSILON || 1.05);
  const matches = [];
  for (const person of persons) {
    if (person.id === personId || !person.centroid) continue;
    if (ignored.has([personId, person.id].sort().join(':'))) continue;
    const distance = lookDistance(source.centroid, person.centroid);
    if (distance > eps) continue;
    const confidence = Math.max(0, Math.min(1, 1 - distance / (eps * 2)));
    if (confidence < DUPLICATE_SUGGESTION_MIN_CONFIDENCE) continue;
    matches.push({ ...toSuggestionPerson(person), distance, confidence });
  }
  matches.sort((a, b) => a.distance - b.distance);
  return matches.slice(0, limit).map(({ distance: _distance, ...match }) => match);
}

// Two faces this close count as alike when comparing people. On the live
// library, the share of faces with such a partner told halves of one account
// from other accounts better than 0.9 or 1.1 did (RC-153).
const ALIKE_FACE_DISTANCE = 1.0;
// Compare at most this many faces per person, the clearest ones.
const EVIDENCE_FACE_LIMIT = 150;
const EVIDENCE_EXAMPLES = 3;

/** The faces that can be shown, clearest first, without those in hidden files. */
function clearestFaces(faces, hiddenFile) {
  return faces
    .filter((face) => face.cropUrl && !hiddenFile(face.mediaUrl))
    .sort((x, y) => (y.qualityScore || 0) - (x.qualityScore || 0));
}

const example = ({ id, cropUrl }) => ({ id, cropUrl });

/**
 * What speaks for and against two people being the same person, for whoever
 * decides on a merge: the most alike pairs of their faces, and each person's
 * clearest faces that look like none of the other's. Examples come from
 * different files. Faces in files for which `hiddenFile(mediaUrl)` is true are
 * not used at all.
 */
function getMatchEvidence(idA, idB, { hiddenFile = () => false } = {}) {
  const [a, b] = [idA, idB].map((id) =>
    clearestFaces(
      loadIndex(['faces'], id).faces.filter((face) => face.personId === id),
      hiddenFile,
    ).slice(0, EVIDENCE_FACE_LIMIT),
  );
  const pairs = [];
  for (const faceA of a) {
    for (const faceB of b) {
      const distance = lookDistance(faceA.embedding, faceB.embedding);
      if (distance <= ALIKE_FACE_DISTANCE) pairs.push({ faceA, faceB, distance });
    }
  }
  pairs.sort((x, y) => x.distance - y.distance);

  const alike = [];
  const usedFiles = new Set();
  for (const { faceA, faceB } of pairs) {
    if (alike.length === EVIDENCE_EXAMPLES) break;
    if (usedFiles.has(faceA.mediaUrl) || usedFiles.has(faceB.mediaUrl)) continue;
    usedFiles.add(faceA.mediaUrl).add(faceB.mediaUrl);
    alike.push({ a: example(faceA), b: example(faceB) });
  }

  const matching = new Set(pairs.flatMap(({ faceA, faceB }) => [faceA, faceB]));
  const summary = (faces, others) => {
    const files = new Map();
    // Without faces to compare with, "looks like none of them" says nothing.
    for (const face of others.length ? faces : []) {
      if (!matching.has(face) && !files.has(face.mediaUrl)) files.set(face.mediaUrl, face);
    }
    return {
      matching: faces.filter((face) => matching.has(face)).length,
      compared: faces.length,
      unlike: [...files.values()].slice(0, EVIDENCE_EXAMPLES).map(example),
    };
  };
  return { alike, a: summary(a, b), b: summary(b, a) };
}

// On the live library 5% of the faces in main groups score below this, and 25%
// of the faces that look like no other: many of those are small, turned away or
// barely detected rather than someone else (RC-151).
const UNCLEAR_FACE_QUALITY = 0.78;
// How much of a group must certainly look different for it to be listed. This
// takes 3 strays among 9 faces, and never lists a group for a single one.
const MIXED_GROUP_MIN_DOUBT = 0.1;
const MIXED_GROUP_OTHERS = 6;

/** Splits faces (at least one) into looks, largest first. A face is in the same look as any face like it. */
function* groupLookSteps(faces) {
  const vectors = [];
  let comparisons = 0;
  for (const face of faces) {
    vectors.push(toUnitLength(face.embedding));
    if (vectors.length % 256 === 0) yield;
  }
  const left = new Set(faces.keys());
  const looks = [];
  for (const first of left) {
    left.delete(first);
    const look = [first];
    for (const i of look) {
      for (const j of left) {
        if (++comparisons % 1024 === 0) yield;
        if (!isNear(vectors[i], vectors[j], ALIKE_FACE_DISTANCE ** 2)) continue;
        left.delete(j);
        look.push(j);
      }
    }
    looks.push(look.sort((a, b) => a - b).map((i) => faces[i]));
  }
  looks.sort((a, b) => b.length - a.length);
  // A look someone confirmed belongs to this person (keepFaces()) is not
  // another look, and neither is a new face that joined it since.
  const confirmed = (look) => look.filter(isKept).length > look.length / 2;
  const others = looks.slice(1);
  return [
    [...looks[0], ...others.filter(confirmed).flat()],
    ...others.filter((look) => !confirmed(look)),
  ];
}

// Existing synchronous callers and the background refresh must agree on
// transitive matches, confirmed faces and the order of equally large looks.
function groupByLook(faces) {
  const steps = groupLookSteps(faces);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

async function groupByLookAsync(faces, ready) {
  const steps = groupLookSteps(faces);
  let step = steps.next();
  while (!step.done) {
    if (!(await ready())) return null;
    step = steps.next();
  }
  return step.value;
}

const isKept = (face) => Boolean(face.keptPersonId) && face.keptPersonId === face.personId;

/** The clearest faces to show for one look, each from a different file. */
function examplesOf(look) {
  const files = new Map();
  for (const face of look) if (!files.has(face.mediaUrl)) files.set(face.mediaUrl, face);
  return [...files.values()].slice(0, EVIDENCE_EXAMPLES).map(example);
}

/**
 * The smallest share that `part` of `whole` faces is evidence for (the lower
 * end of the 95% Wilson interval), so 2 of 4 counts for less than 20 of 40.
 */
function certainShare(part, whole) {
  const z2 = 1.96 ** 2;
  const share = part / whole;
  const margin = Math.sqrt(z2 * ((share * (1 - share)) / whole + z2 / (4 * whole ** 2)));
  return (share + z2 / (2 * whole) - margin) / (1 + z2 / whole);
}

/** How mixed one person's faces (clearest first) are, or null if they are not. */
function findMixedLooks(personId, all) {
  const faces = all.slice(0, EVIDENCE_FACE_LIMIT);
  if (faces.length < 2) return null;
  const [main, ...others] = groupByLook(faces);
  const outside = others.flat();
  const doubt = certainShare(outside.length, faces.length);
  if (doubt < MIXED_GROUP_MIN_DOUBT) return null;
  return {
    personId,
    doubt,
    faces: all.length,
    compared: faces.length,
    outside: outside.length,
    unclear: outside.filter((face) => (face.qualityScore || 0) < UNCLEAR_FACE_QUALITY).length,
    main: { count: main.length, examples: examplesOf(main) },
    others: others
      .slice(0, MIXED_GROUP_OTHERS)
      .map((look) => ({ count: look.length, example: example(look[0]) })),
  };
}

// Person id -> { key, mixed }, where `key` names the faces that were compared.
// Comparing everyone takes about 6 s on Heimdal, so only people whose faces
// (or hidden files) changed since are compared again.
const comparedLooks = new Map();
let comparison = Promise.resolve();
// Other requests get through after about this many faces.
const COMPARE_BATCH_FACES = 400;

async function compareLooks(people, hiddenFile) {
  const faceIds = sqliteStore.listFaceIdsByPerson();
  for (const id of comparedLooks.keys()) if (!faceIds.has(id)) comparedLooks.delete(id);
  const withFaces = people.filter(({ id }) => faceIds.has(id));
  const changed = [];
  for (const { id, mediaUrls } of withFaces) {
    const key = [faceIds.get(id), ...(mediaUrls || []).filter(hiddenFile)].join('\n');
    if (comparedLooks.get(id)?.key !== key) changed.push({ id, key });
  }
  // Several people per read, because every read also parses the list of indexed files.
  while (changed.length) {
    const batch = [];
    for (let faces = 0; changed.length && faces < COMPARE_BATCH_FACES;) {
      batch.push(changed.pop());
      faces += faceIds.get(batch.at(-1).id).split(',').length;
    }
    const ids = batch.map(({ id }) => id);
    const byPerson = Map.groupBy(
      loadFaces(sqliteStore.readFacesOf([], ids)),
      (face) => face.personId,
    );
    for (const { id, key } of batch) {
      const faces = clearestFaces(byPerson.get(id) || [], hiddenFile);
      comparedLooks.set(id, { key, mixed: findMixedLooks(id, faces) });
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return withFaces
    .map(({ id }) => comparedLooks.get(id)?.mixed)
    .filter(Boolean)
    .sort((a, b) => b.doubt - a.doubt)
    .map(({ doubt: _doubt, ...group }) => group);
}

/**
 * The people whose faces do not all look alike, most doubtful first, with why:
 * how many faces are outside the main look, how many of those are unclear, and
 * examples of each. Only reports; which faces to move or reject stays a manual
 * choice. Faces in files for which `hiddenFile(mediaUrl)` is true are not used
 * at all.
 */
function getMixedGroups(people, { hiddenFile = () => false } = {}) {
  // One at a time: a second request then finds everyone already compared.
  const result = comparison.then(() => compareLooks(people, hiddenFile));
  comparison = result.catch(() => {});
  return result;
}

// Two looks this far apart are rarely one person. On the live library 99% of
// different accounts are, while the looks within one account are mostly well
// below or well above it (RC-152).
const OTHER_PERSON_DISTANCE = 1.1;

/**
 * The looks among one person's faces that may be someone else, each with all
 * of its faces: those that differ most clearly first, then the larger ones. A
 * single face is not a look; it can be moved on its own. `distance` is how far
 * a look's average is from the largest look's, and `spread` how far its own
 * faces are from its average. `dropped` counts faces that were not kept (RC-202),
 * so files of theirs may be missing from a look. Returns null for an unknown
 * person.
 */
function getSplitSuggestions(personId, { hiddenFile = () => false } = {}) {
  const index = loadIndex(['persons', 'faces'], personId);
  if (!index.persons.length) return null;
  const faces = clearestFaces(index.faces, hiddenFile);
  const dropped = index.persons[0].droppedFaces || 0;
  if (!faces.length)
    return { faces: 0, dropped, kept: [], main: { count: 0, examples: [] }, looks: [] };
  const averageOf = (look) => centroid(look.map((face) => face.embedding));
  const [main, ...others] = groupByLook(faces);
  const mainAverage = averageOf(main);
  const looks = others
    .filter((look) => look.length > 1)
    .map((look) => {
      const average = averageOf(look);
      const distance = lookDistance(average, mainAverage);
      const apart = look.reduce((sum, face) => sum + lookDistance(face.embedding, average), 0);
      return {
        distance,
        spread: apart / look.length,
        maybeSame: distance < OTHER_PERSON_DISTANCE,
        files: new Set(look.map((face) => face.mediaUrl)).size,
        manual: look.filter((face) => face.pinnedPersonId).length,
        faces: look.map((face) => ({ ...example(face), mediaUrl: face.mediaUrl })),
      };
    });
  looks.sort((a, b) => a.maybeSame - b.maybeSame || b.faces.length - a.faces.length);
  return {
    faces: faces.length,
    dropped,
    kept: faces.filter(isKept).map((face) => face.id),
    main: { count: main.length, examples: examplesOf(main) },
    looks,
  };
}

/**
 * The face a person's cover shows. An automatic pick is not recorded, but the
 * cover is a copy of that face's crop. While the Vault is locked a cover is only
 * shown when its face is known to come from a visible file.
 */
function coverFaceId(person, faces) {
  if (faces.some((face) => face.id === person.pinnedCoverFaceId)) return person.pinnedCoverFaceId;
  const read = (name) => {
    try {
      return fs.readFileSync(path.join(FACES_DIR, name));
    } catch {
      return null;
    }
  };
  const cover = read(`${person.id}.jpg`);
  const source =
    cover && faces.find((face) => face.cropUrl && read(`${face.id}.jpg`)?.equals(cover));
  return source?.id ?? null;
}

/**
 * Keeps at most `limit` of a person's faces and returns the others, or none
 * when there are not too many. Changes `person`, but not `faces` nor any file.
 * Files that lose their last face stay with the person as linked ones.
 */
function dropSurplusFaces(person, faces, limit) {
  if (!limit || faces.length <= limit) return [];
  const averageOf = (look) => centroid(look.map((face) => face.embedding));
  const [main, ...looks] = groupByLook(faces);
  const mainAverage = averageOf(main);
  // A look closer than this is usually the same person at another angle.
  const isOther = (look) => lookDistance(averageOf(look), mainAverage) >= OTHER_PERSON_DISTANCE;
  const others = looks.filter(isOther);
  const kept = chooseFaces(
    { main, others, rest: looks.filter((look) => !others.includes(look)).flat() },
    { limit, coverId: coverFaceId(person, faces) },
  );
  const surplus = faces.filter((face) => !kept.has(face));
  const shown = new Set([...kept].map((face) => face.mediaUrl));
  const emptied = [...new Set(surplus.map((face) => face.mediaUrl))].filter(
    (url) => url && !shown.has(url),
  );
  // The cover stays: it was picked from all of them and is a picture of its own.
  Object.assign(person, averageLook([...kept]), { faceCount: kept.size });
  person.linkedMediaUrls = [...new Set([...linkedMediaUrls(person), ...emptied])];
  person.mediaUrls = [...new Set([...(person.mediaUrls || []), ...emptied])];
  person.droppedFaceUrls = [...new Set([...(person.droppedFaceUrls || []), ...emptied])];
  person.droppedFaces = (person.droppedFaces || 0) + surplus.length;
  return surplus;
}

/** Applies the limit to everyone in `index` and returns the faces that had to go. */
function limitFaces(index, limit = config.MAX_FACES_PER_PERSON) {
  if (!limit) return [];
  const byPerson = Map.groupBy(index.faces || [], (face) => face.personId);
  const surplus = new Set(
    (index.persons || []).flatMap((person) =>
      dropSurplusFaces(person, byPerson.get(person.id) || [], limit),
    ),
  );
  if (surplus.size) index.faces = index.faces.filter((face) => !surplus.has(face));
  return [...surplus];
}

/**
 * Applies the limit to one person who is already in the index, for
 * scripts/limit-faces.js, or says with `dryRun` what that would do. Null when
 * there is no such person. Writes only that person, in a short transaction, so
 * the server can keep running: a scan that is under way notices the change and
 * starts its last step again.
 */
function limitPersonFaces(personId, limit, { dryRun = false } = {}) {
  const read = () => {
    const index = loadIndex(['persons', 'faces'], personId);
    return {
      person: index.persons.find((item) => item.id === personId),
      faces: index.faces.filter((face) => face.personId === personId),
    };
  };
  const stampOf = ({ person, faces }) => indexAssignmentStamp({ persons: [person], faces });
  const before = read();
  const { person, faces } = before;
  if (!person) return null;
  const stamp = stampOf(before);
  // Comparing a thousand faces takes seconds, so this is done before the lock.
  const surplus = dropSurplusFaces(person, faces, limit);
  const result = {
    name: person.name,
    faces: faces.length,
    dropped: surplus.length,
    emptied: droppedFaceUrls(person).length,
  };
  if (dryRun || !surplus.length) return result;
  sqliteStore.transaction(() => {
    const now = read();
    if (!now.person || stampOf(now) !== stamp)
      throw new Error('Their faces changed meanwhile. Run this again.');
    faceCorrections.rememberDropped(surplus, [person]);
    sqliteStore.removeFaceIndexEntities(
      'faces',
      surplus.map((face) => face.id),
    );
    sqliteStore.updateFaceIndexEntity('persons', personId, (entry) =>
      Object.assign(entry, person, { centroid: serialiseVector(person.centroid) }),
    );
  });
  removeDroppedPictures(surplus);
  return result;
}

/** The faces with these ids, or null unless all of them are `personId`'s and not hidden. */
function facesToChange(faces, personId, faceIds, hiddenFile = () => false) {
  const ids = new Set(faceIds);
  const found = faces.filter(
    (face) => ids.has(face.id) && face.personId === personId && !hiddenFile(face.mediaUrl),
  );
  return found.length && found.length === ids.size ? found : null;
}

/**
 * Records that these faces do belong to the person they are filed under,
 * however different they look, or takes that back. Only the suggestions use
 * it: unlike a pin it does not change how faces are grouped.
 */
function keepFaces(personId, faceIds, keep = true, { hiddenFile } = {}) {
  const { faces } = loadIndex(['faces'], personId);
  const changed = facesToChange(faces, personId, faceIds, hiddenFile);
  if (!changed) return false;
  sqliteStore.transaction(() => {
    for (const { id } of changed)
      sqliteStore.updateFaceIndexEntity('faces', id, (face) => {
        if (keep) face.keptPersonId = personId;
        else delete face.keptPersonId;
      });
    const lookShare = computeLookShare(loadIndex(['faces'], personId).faces);
    sqliteStore.updateFaceIndexEntity('persons', personId, (person) => {
      person.lookShare = lookShare;
    });
  });
  comparedLooks.delete(personId);
  return true;
}

/**
 * Moves faces that turned out to be someone else to a new person, or to
 * `targetId`, for good (see reassignFace()). An account keeps its own posts,
 * also those without a face of theirs left. A new person is kept separate from
 * the one they were found in, so nothing suggests merging them again.
 */
function splitPerson(personId, faceIds, { name = '', targetId, hiddenFile } = {}) {
  const refuse = (status, error) => ({ ok: false, status, error });
  const index = loadSliceIndex();
  if (!index) return refuse(409, 'Run a full scan before moving faces');
  const person = index.persons.find((item) => item.id === personId);
  let target = index.persons.find((item) => item.id === targetId);
  if (!person || (targetId && !target)) return refuse(404, 'Person not found');
  if (person === target) return refuse(400, 'These faces are already filed under this person');
  const faces = loadFaces(sqliteStore.readFacesOf([], target ? [personId, targetId] : [personId]));
  const moved = facesToChange(faces, personId, faceIds, hiddenFile);
  if (!moved) return refuse(409, 'These faces have changed. Refresh and try again');
  const left = faces.filter((face) => face.personId === personId && !moved.includes(face));
  if (!left.length) return refuse(400, 'Leave at least one face, or rename this person instead');

  const pairs = index.ignoredDuplicatePairs || [];
  if (!target) {
    target = {
      id: newId('person'),
      name: name || `Person ${nextPersonNumber(index.persons)}`,
      nameSource: name ? 'custom' : 'default',
      mediaUrls: [],
      identityHandle: null,
      jid: null,
      pinnedCoverFaceId: null,
      mergedHandleAliases: [],
    };
    index.persons.push(target);
    pairs.push([personId, target.id].sort().join(':'));
  }
  const owners = mapHandleOwners(index.persons);
  for (const face of moved) {
    face.personId = target.id;
    face.pinnedPersonId = target.id;
  }
  const leftUrls = new Set(left.map((face) => face.mediaUrl));
  const emptied = moved.filter((face) => !leftUrls.has(face.mediaUrl));
  const ownPosts = emptied.filter((face) => owners.get(face.sourceHandle) === personId);
  const linked = new Set([...linkedMediaUrls(person), ...ownPosts.map((face) => face.mediaUrl)]);
  if (linked.size) person.linkedMediaUrls = [...linked];
  const lost = new Set(emptied.map((face) => face.mediaUrl).filter((url) => !linked.has(url)));
  person.mediaUrls = person.mediaUrls.filter((url) => !lost.has(url));
  target.mediaUrls = [...new Set([...target.mediaUrls, ...moved.map((face) => face.mediaUrl)])];

  if (moved.some((face) => face.id === person.pinnedCoverFaceId)) person.pinnedCoverFaceId = null;
  recomputePersonFromFaces(person, left);
  // The clearest face left may be yet another stranger's.
  if (!person.pinnedCoverFaceId) {
    person.faceUrl = copyBestCrop(personId, groupByLook(left)[0]);
  }
  recomputePersonFromFaces(
    target,
    faces.filter((face) => face.personId === target.id),
  );

  sqliteStore.transaction(() => {
    vaultStore.captureIndexedMedia(index.persons, MEDIA_ROOT);
    for (const { id } of moved)
      sqliteStore.updateFaceIndexEntity('faces', id, (face) => {
        face.personId = target.id;
        face.pinnedPersonId = target.id;
        delete face.keptPersonId;
      });
    index.ignoredDuplicatePairs = pairs;
    saveIndexFields({ ...index, ...serializeCuration(index) }, [
      'persons',
      'ignoredDuplicatePairs',
    ]);
  });
  return {
    ok: true,
    moved: moved.length,
    person: {
      id: target.id,
      name: target.name,
      slug: sqliteStore.getPersonSlug(target.id) ?? undefined,
    },
  };
}

/**
 * The files in which this person and someone else both have a face, as a map
 * from the other person's id to file URLs. Only faces count: a file added by
 * hand or kept as an account's own post does not show who is in it. An account
 * collects every face in its own posts, so whoever is with them there only
 * appears once their faces are split off.
 */
function getSeenTogether(personId) {
  // An index that needs a rebuild has no usable faces, as in loadIndex().
  if (loadIndex([]).needsRebuild) return new Map();
  const together = new Map();
  for (const { person, url } of sqliteStore.listSharedFiles(personId)) {
    const mediaUrl = normalizeMediaUrl(url);
    if (!mediaUrl) continue;
    if (!together.has(person)) together.set(person, []);
    together.get(person).push(mediaUrl);
  }
  return together;
}

function toSuggestionPerson(person) {
  return {
    id: person.id,
    name: person.name,
    faceUrl: person.faceUrl,
    faceCount: person.faceCount || 0,
    sourceHandles: person.sourceHandles || [],
  };
}

function dismissDuplicatePersonSuggestion(idA, idB) {
  if (!idA || !idB || idA === idB) return false;
  const index = loadIndex([]);
  const key = [idA, idB].sort().join(':');
  if (!(index.ignoredDuplicatePairs || []).includes(key)) {
    index.ignoredDuplicatePairs = [...(index.ignoredDuplicatePairs || []), key];
    saveIndexFields(index, ['ignoredDuplicatePairs']);
  }
  return true;
}

function renamePerson(id, name) {
  const index = loadIndex(['persons'], id);
  if (!index.persons.some((person) => person.id === id)) return false;
  // An explicit rename is always a custom name from here on — even if the
  // user types something that happens to look like "Person 5". Without
  // this, rebuildPersons()'s default-name dedup could rename it later.
  return sqliteStore.updateFaceIndexEntity('persons', id, (person) => {
    person.name = name;
    person.nameSource = 'custom';
  });
}

// Best effort: a crop that stays behind is clutter, not a reason to fail.
function removeCrop(face) {
  if (!face.cropUrl) return;
  try {
    fs.rmSync(path.join(FACES_DIR, face.cropUrl.split('/').pop()), { force: true });
  } catch (error) {
    logger.warn(`[rollcallIndexer] could not remove a rejected face's crop: ${error.message}`);
  }
}

// The crops of faces that were not kept, and the thumbnails of their moments in
// a video. While the Vault is locked, such a thumbnail is recognised by the
// faces in the index (lockedGridThumbs() in lib/faceRoutes.js), so one that
// stayed behind would be served.
function removeDroppedPictures(faces) {
  const { removeFrameThumb } = require('./thumbnailer');
  for (const face of faces) {
    if (ownsCrop(face)) removeCrop(face);
    const rel = vaultStore.relFromUrl(face.mediaUrl);
    if (face.frameSec == null || !rel) continue;
    try {
      removeFrameThumb(rel, face.frameSec);
    } catch (error) {
      logger.warn(`[rollcallIndexer] could not remove a dropped face's frame: ${error.message}`);
    }
  }
}

function linkableMediaUrl(mediaUrl) {
  const absPath = mediaUrlToPath(mediaUrl);
  return absPath && fs.existsSync(absPath) ? normalizeMediaUrl(mediaUrl) : null;
}

// Makes a person by hand from one file, for people face detection cannot find
// there. See linkedMediaUrls() for how they stay in the index without faces.
function createPerson(name, mediaUrl) {
  const url = linkableMediaUrl(mediaUrl);
  if (!url) return { ok: false, status: 404, error: 'File not found' };
  const index = loadIndex(['persons']);
  // Saving would replace the old index before a scan has carried its people over.
  if (index.needsRebuild)
    return { ok: false, status: 409, error: 'Run a full scan before adding people' };
  const id = newId('person');
  index.persons.push(
    personWithoutFaces(
      {
        id,
        name,
        nameSource: 'custom',
        identityHandle: null,
        jid: null,
        mergedHandleAliases: [],
      },
      [url],
    ),
  );
  saveIndexFields(serializeCuration(index), ['persons']);
  return { ok: true, person: { id, name, slug: sqliteStore.getPersonSlug(id) ?? undefined } };
}

// Attaches a file to an existing person by hand. Its faces keep their people.
function linkPersonMedia(id, mediaUrl) {
  const url = linkableMediaUrl(mediaUrl);
  if (!url) return { ok: false, status: 404, error: 'File not found' };
  if (!loadIndex(['persons'], id).persons.length)
    return { ok: false, status: 404, error: 'Person not found' };
  sqliteStore.updateFaceIndexEntity('persons', id, (person) => {
    person.linkedMediaUrls = Array.from(new Set([...linkedMediaUrls(person), url]));
    person.mediaUrls = Array.from(new Set([...(person.mediaUrls || []), url]));
  });
  return { ok: true };
}

/**
 * Puts files that came from `handle`'s account on that account's person, for
 * the ones no face of theirs was found in. An account without a person gets
 * one, whom later scans give the account's faces.
 */
function linkAccountMedia(handle, mediaUrls, { dryRun = false } = {}) {
  const index = loadIndex(['persons']);
  // Saving would replace the old index before a scan has carried its people over.
  if (index.needsRebuild) return { ok: false, error: 'Run a full scan before adding people' };
  const ownerId = mapHandleOwners(index.persons).get(handle);
  const owner = index.persons.find((person) => person.id === ownerId);
  const known = new Set(owner?.mediaUrls);
  const linked = [...new Set(mediaUrls.map(linkableMediaUrl))].filter(
    (url) => url && !known.has(url),
  );
  const id = owner?.id || newId('person');
  const result = { ok: true, personId: id, created: !owner && linked.length > 0, linked };
  if (dryRun || !linked.length) return result;
  if (owner) {
    // Files of a person who is in the Vault belong there too, as in saveIndex().
    sqliteStore.transaction(() => {
      vaultStore.captureIndexedMedia([{ id, mediaUrls: linked }], MEDIA_ROOT);
      sqliteStore.updateFaceIndexEntity('persons', id, (person) => {
        person.linkedMediaUrls = [...new Set([...linkedMediaUrls(person), ...linked])];
        person.mediaUrls = [...new Set([...(person.mediaUrls || []), ...linked])];
      });
    });
    return result;
  }
  index.persons.push(
    personWithoutFaces(
      {
        id,
        name: handle,
        nameSource: 'default',
        identityHandle: handle,
        jid: null,
        mergedHandleAliases: [],
      },
      linked,
    ),
  );
  saveIndexFields(serializeCuration(index), ['persons']);
  return result;
}

// Undoes linkPersonMedia(). A person left with no files and no faces is removed.
function unlinkPersonMedia(id, mediaUrl) {
  const url = normalizeMediaUrl(mediaUrl);
  const index = loadIndex(['persons', 'faces', 'favoritePersons'], id);
  const person = index.persons[0];
  if (!person || !linkedMediaUrls(person).includes(url))
    return { ok: false, status: 404, error: 'This file was not added to that person by hand' };
  const linked = linkedMediaUrls(person).filter((item) => item !== url);
  if (!linked.length && !index.faces.length) {
    sqliteStore.transaction(() => {
      sqliteStore.removeFaceIndexEntity('persons', id);
      sqliteStore.patchFaceIndex({
        favoritePersons: index.favoritePersons.filter((favId) => favId !== id),
      });
    });
    return { ok: true, removed: true };
  }
  const hasFace = index.faces.some((face) => face.mediaUrl === url);
  sqliteStore.updateFaceIndexEntity('persons', id, (entry) => {
    if (!index.faces.length) {
      Object.assign(entry, personWithoutFaces(entry, linked));
      return;
    }
    entry.linkedMediaUrls = linked;
    if (!hasFace) entry.mediaUrls = entry.mediaUrls.filter((item) => item !== url);
  });
  return { ok: true, removed: false };
}

function mergePerson(sourceId, targetId) {
  const left = loadIndex(['persons', 'faces', 'favoritePersons'], sourceId);
  const right = loadIndex(['persons', 'faces'], targetId);
  const index = {
    ...left,
    persons: [...left.persons, ...right.persons],
    faces: [...left.faces, ...right.faces],
  };
  const source = index.persons.find((item) => item.id === sourceId);
  const target = index.persons.find((item) => item.id === targetId);
  if (!source || !target || source === target) return false;

  const before = serializeCuration(index);
  const sourceFaces = index.faces.filter((face) => face.personId === sourceId);
  for (const face of sourceFaces) {
    face.personId = targetId;
    // Every manual merge is an assignment decision, including merges into
    // handle-less people. Pin all moved faces so a later DBSCAN pass cannot
    // split the source back out or send it to a previous pin target.
    face.pinnedPersonId = targetId;
    if (face.keptPersonId === sourceId) face.keptPersonId = targetId;
  }

  // The retained cluster is part of the same explicit merge decision.
  // Pin its existing faces as well, so changing its centroid or inheriting
  // a handle cannot detach those faces on the next rebuild.
  for (const face of index.faces) {
    if (face.personId === targetId) face.pinnedPersonId = targetId;
  }
  // Previously the handle-group rebuild promoted a handle-less target when
  // absorbing a handle owner. Preserve that identity now that these faces
  // bypass the automatic handle-group pass.
  target.identityHandle = target.identityHandle || source.identityHandle || null;

  target.mediaUrls = Array.from(
    new Set([...(target.mediaUrls || []), ...(source.mediaUrls || [])]),
  );
  const targetFaces = index.faces.filter((face) => face.personId === targetId);
  // Counted from the faces actually held, not summed from the two stored
  // faceCounts — those drift (a face dropped by loadIndex for a malformed
  // embedding, an earlier merge of an already-drifted count) and summing
  // compounds the drift with every merge. deleteMediaFile does the same.
  target.faceCount = targetFaces.length;
  // person.centroid is only ever read by matchExistingPerson()'s embedding-
  // distance rematch, which handle-known faces never participate in either
  // side of (identity-having persons are excluded from that candidate pool
  // entirely, and a handle-known face's own identity comes from its handle,
  // never embedding proximity — see rebuildPersons()). Computing it from
  // *every* targetFace would let a merged-in handle-known face (e.g.
  // absorbing @bob into a handle-less clustered person) drag target's
  // centroid toward that face's embedding, corrupting the match for
  // target's own genuinely-clustered faces on the very next rebuild. Falls
  // back to every targetFace only if none of them are handle-less (nothing
  // for embedding-distance matching to key off of either way).
  const handleLessTargetFaces = targetFaces.filter((face) => !face.sourceHandle);
  const centroidFaces = handleLessTargetFaces.length ? handleLessTargetFaces : targetFaces;
  target.centroid = centroid(
    centroidFaces.map((face) => face.embedding),
    centroidFaces.map((face) => face.qualityScore),
  );
  target.lookShare = computeLookShare(targetFaces);
  // Only target's own prior cover pick can win here, never source's — its
  // pinnedCoverFaceId names a face that (post-merge) now belongs to target
  // anyway, but source's face ids are meaningless once source is gone.
  target.faceUrl = copyBestCrop(
    target.id,
    targetFaces,
    target.pinnedCoverFaceId && targetFaces.find((face) => face.id === target.pinnedCoverFaceId),
  );
  target.sourceHandles = computeSourceHandles(targetFaces);
  const linked = new Set([...linkedMediaUrls(target), ...linkedMediaUrls(source)]);
  keepDroppedFaces(target, [source]);
  if (linked.size) {
    target.linkedMediaUrls = [...linked];
    if (!targetFaces.length) Object.assign(target, personWithoutFaces(target));
  }
  // Source's own identity (its handle, plus any handles already merged into
  // it) must survive this merge too, or the next rebuild's handle-group
  // loop regroups source's still-sourceHandle-tagged faces into a fresh
  // person for that handle, silently undoing this merge — see
  // rebuildPersons()'s handleOwner map, which resolves every one of these
  // aliases back to targetId.
  target.mergedHandleAliases = Array.from(
    new Set([
      ...(target.mergedHandleAliases || []),
      ...(source.identityHandle ? [source.identityHandle] : []),
      ...(source.mergedHandleAliases || []),
    ]),
  );
  index.persons = index.persons.filter((item) => item.id !== sourceId);

  // Whoever was kept separate from the source stays separate from the target.
  // Merging these two is the newer decision about the pair they form.
  index.ignoredDuplicatePairs = [
    ...new Set(
      (index.ignoredDuplicatePairs || [])
        .map((pair) => pair.split(':').map((id) => (id === sourceId ? targetId : id)))
        .filter(([a, b]) => a !== b)
        .map((ids) => ids.sort().join(':')),
    ),
  ];

  // A favorited source carries the favorite into the merged target rather
  // than just dropping it — the person the user cared about still exists,
  // just under targetId now.
  if ((index.favoritePersons || []).includes(sourceId)) {
    index.favoritePersons = (index.favoritePersons || []).filter((favId) => favId !== sourceId);
    if (!index.favoritePersons.includes(targetId)) {
      index.favoritePersons.push(targetId);
    }
  }

  const operation = {
    id: newId('operation'),
    type: 'person_merge',
    createdAt: new Date().toISOString(),
    sourceId,
    targetId,
    sourceName: source.name,
    targetName: target.name,
    faceCount: sourceFaces.length,
    before,
    after: serializeCuration(index),
  };
  sqliteStore.transaction(() => {
    // Audit and assignments commit together; unrelated rows are untouched.
    sqliteStore.set('operation-history', operation, operation.id);
    for (const face of index.faces) {
      sqliteStore.updateFaceIndexEntity('faces', face.id, (entry) => {
        entry.personId = face.personId;
        entry.pinnedPersonId = face.pinnedPersonId;
        if (face.keptPersonId) entry.keptPersonId = face.keptPersonId;
      });
    }
    const encodedTarget = operation.after.persons.find((person) => person.id === targetId);
    sqliteStore.updateFaceIndexEntity('persons', targetId, (entry) =>
      Object.assign(entry, encodedTarget),
    );
    sqliteStore.removeFaceIndexEntity('persons', sourceId);
    sqliteStore.patchFaceIndex({
      favoritePersons: index.favoritePersons,
      ignoredDuplicatePairs: index.ignoredDuplicatePairs,
    });
  });
  try {
    const faceFile = path.join(FACES_DIR, `${sourceId}.jpg`);
    if (fs.existsSync(faceFile)) fs.unlinkSync(faceFile);
  } catch (error) {
    logger.warn(`Merged person cover cleanup failed: ${error.message}`);
  }
  return true;
}

function serializeCuration(index) {
  return {
    persons: (index.persons || []).map((person) => ({
      ...person,
      centroid: serialiseVector(person.centroid),
    })),
    faces: (index.faces || []).map((face) => ({
      ...face,
      embedding: serialiseVector(face.embedding),
    })),
    favoritePersons: [...(index.favoritePersons || [])],
  };
}

function getOperationHistory() {
  return sqliteStore
    .list('operation-history')
    .map(({ before: _before, after: _after, ...summary }) => summary);
}

function deletePerson(id) {
  const index = loadIndex();
  const exists = index.persons.some((item) => item.id === id);
  if (!exists) return false;
  for (const face of index.faces || []) {
    if (face.personId === id) face.personId = null;
  }
  index.persons = index.persons.filter((item) => item.id !== id);
  index.favoritePersons = (index.favoritePersons || []).filter((favId) => favId !== id);
  const faceFile = path.join(FACES_DIR, `${id}.jpg`);
  if (fs.existsSync(faceFile)) fs.unlinkSync(faceFile);
  saveIndex(index);
  return true;
}

function resolvePersonPath(segment) {
  // Run the existing legacy index import even when the first request is a slug.
  loadIndex([]);
  return sqliteStore.resolvePersonPath(segment);
}

// Per-face crop info for a person's face-review grid (the web person page) —
// getPersons()/GET /persons/:id only ever expose one aggregate faceUrl per
// person (copyBestCrop's pick), never the individual detections behind it.
// Each face already has its own standalone crop on disk from writeFaceCrop()
// at detection time, so this is just exposing data that already exists.
// An indexed lookup reads only this person and their individual detections.
// Returns null for an unknown id (same
// as getPersons().find(...) returning undefined) rather than throwing.
function getPersonWithFaces(id) {
  const index = loadIndex(['persons', 'faces', 'favoritePersons'], id);
  const person = (index.persons || []).find((item) => item.id === id);
  if (!person) return null;
  return {
    id: person.id,
    name: person.name,
    faceUrl: person.faceUrl,
    mediaUrls: person.mediaUrls || [],
    count: faceTotal(person),
    favorite: (index.favoritePersons || []).includes(person.id),
    jid: person.jid || null,
    confidence: typeof person.lookShare === 'number' ? person.lookShare : null,
    // The authoritative handle a handle-keyed person was built from (see
    // rebuildPersons()'s handle-group loop) — null for a handle-less
    // person, or one merged out of a second handle after this field was
    // set (mergePerson() doesn't touch it, see the memory note on that
    // gap). The client prefers this over scanning this person's own files
    // for the first one with an author handle, which for a merged
    // multi-handle person is arbitrary/file-order-dependent.
    identityHandle: person.identityHandle || null,
    sourceHandles: person.sourceHandles || [],
    faces: (index.faces || [])
      .filter((face) => face.personId === id)
      .map((face) => ({
        id: face.id,
        cropUrl: face.cropUrl,
        ...(face.frameSec != null && { frameSec: face.frameSec }),
        mediaUrl: face.mediaUrl,
        qualityScore: face.qualityScore,
        // Lets the UI offer "unpin" only where it actually does anything —
        // an unpinned face has nothing for unpinFace() to clear.
        pinned: Boolean(face.pinnedPersonId),
        // Lets the UI show which face is the current manually-set cover
        // (vs. the auto-pick) — see setFaceCover()/pinnedCoverFaceId.
        isCover: face.id === person.pinnedCoverFaceId,
      })),
  };
}

// Removes one face *detection* — "this crop is a false positive" or "this
// isn't actually this person" — durably: face detection only ever runs
// once per file (already-indexed files are never rescanned, see
// eligibleFiles(), and lib/faceCorrections.js leaves the face out when the
// file is), so a rejected face can't come back on its own the way
// a manual person-to-person reassignment currently would (rebuildPersons()
// reclusters every face from its embedding on every scan, with no concept
// of a pinned/manual assignment yet — see the roadmap note on this).
// Deleting the detection outright sidesteps that entirely: there's nothing
// left for the next rebuild to recluster.
//
// Bookkeeping mirrors deleteMediaFileFromIndex below almost exactly, just
// scoped to one face instead of every face on a whole media file.
function rejectFace(faceId) {
  const slice = loadRejectionSlice(faceId);
  const index = slice ? slice.index : loadIndex();
  const face = (index.faces || []).find((item) => item.id === faceId);
  if (!face) return false;

  index.faces = index.faces.filter((item) => item.id !== faceId);

  const remainingCropUrls = new Set(index.faces.map((item) => item.cropUrl).filter(Boolean));
  if (face.cropUrl && !remainingCropUrls.has(face.cropUrl)) {
    try {
      const cropPath = path.join(FACES_DIR, face.cropUrl.split('/').pop());
      if (fs.existsSync(cropPath)) fs.unlinkSync(cropPath);
    } catch {
      // best-effort — must not stop saveIndex(index) below from
      // persisting the face removal already computed
    }
  }

  const person = face.personId ? index.persons.find((item) => item.id === face.personId) : null;
  if (person) {
    const remainingFaces = index.faces.filter((item) => item.personId === person.id);
    if (!remainingFaces.length) {
      retirePersonWithoutFaces(index, person);
      const faceFile = path.join(FACES_DIR, `${person.id}.jpg`);
      try {
        if (fs.existsSync(faceFile)) fs.unlinkSync(faceFile);
      } catch {
        // best-effort — see comment above
      }
    } else {
      // Drop this face's mediaUrl from the person's list only if no
      // remaining face of theirs still references it — a media file can
      // hold more than one of this person's faces (e.g. two frames of the
      // same video).
      const remainingUrls = new Set([
        ...remainingFaces.map((item) => item.mediaUrl),
        ...linkedMediaUrls(person),
      ]);
      person.mediaUrls = (person.mediaUrls || []).filter(
        (url) => url !== face.mediaUrl || remainingUrls.has(url),
      );
      person.faceCount = remainingFaces.length;
      person.centroid = centroid(
        remainingFaces.map((item) => item.embedding),
        remainingFaces.map((item) => item.qualityScore),
      );
      person.lookShare = computeLookShare(remainingFaces);
      // Clear a pin that pointed at the very face just rejected — copyBestCrop
      // would fall back to the auto-pick anyway (the pin no longer resolves
      // to any of remainingFaces), but leaving the dangling id around would
      // make the UI think a cover is still manually set when it isn't.
      if (person.pinnedCoverFaceId === faceId) person.pinnedCoverFaceId = null;
      person.faceUrl = copyBestCrop(
        person.id,
        remainingFaces,
        person.pinnedCoverFaceId &&
          remainingFaces.find((item) => item.id === person.pinnedCoverFaceId),
      );
      person.sourceHandles = computeSourceHandles(remainingFaces);
    }
  }

  sqliteStore.transaction(() => {
    faceCorrections.rememberRejected(face);
    if (slice) saveIndexSlice(slice, () => sqliteStore.removeFaceIndexEntity('faces', faceId));
    else saveIndex(index);
  });
  return true;
}

// Every distinct, non-null TikTok @handle across a face list, sorted for a
// stable diff/display order — a person can carry more than one when their
// media came from several accounts (reposts, a friend's video they're
// also in, ...). Shared by every spot below that (re)computes a person's
// aggregate fields from its current face set.
function computeSourceHandles(faces) {
  return Array.from(new Set(faces.map((face) => face.sourceHandle).filter(Boolean))).sort();
}

// Recomputes a person's faceCount/centroid/confidence/faceUrl/sourceHandles
// from a given face list — shared by reassignFace (its shrinking source and
// growing target) and rebuildPersons' pinned-face reconciliation pass below.
function recomputePersonFromFaces(person, faces) {
  Object.assign(person, averageLook(faces), { faceCount: faces.length });
  person.faceUrl = copyBestCrop(
    person.id,
    faces,
    person.pinnedCoverFaceId && faces.find((face) => face.id === person.pinnedCoverFaceId),
  );
  person.sourceHandles = computeSourceHandles(faces);
}

/** A person's `centroid` and `lookShare` from a list of their faces. */
function averageLook(faces) {
  // Same reasoning as mergePerson()'s own centroid recompute above — a
  // handle-known face pinned/merged onto this person would otherwise drag
  // its centroid toward that face's embedding, corrupting matchExistingPerson()'s
  // rematch of this person's genuinely-clustered faces on the next rebuild.
  const handleLessFaces = faces.filter((face) => !face.sourceHandle);
  const centroidFaces = handleLessFaces.length ? handleLessFaces : faces;
  return {
    centroid: centroid(
      centroidFaces.map((face) => face.embedding),
      centroidFaces.map((face) => face.qualityScore),
    ),
    lookShare: computeLookShare(faces),
  };
}

// Moves one face to a *different* existing person — durably. Sets
// face.pinnedPersonId so rebuildPersons() (below) respects it on every
// future rescan instead of reclustering it away by embedding distance like
// an unpinned face would be. Both the face's old and new person get their
// faceCount/centroid/confidence/mediaUrls/faceUrl recomputed immediately —
// same as rejectFace above — so the UI reflects the move before any
// rescan, not just after. Only reassigns onto an *existing* person (an
// unknown targetPersonId fails, same as an unknown faceId).
function reassignFace(faceId, targetPersonId) {
  const index = loadIndex();
  const face = (index.faces || []).find((item) => item.id === faceId);
  if (!face) return false;
  const target = (index.persons || []).find((item) => item.id === targetPersonId);
  if (!target) return false;

  const oldPersonId = face.personId;
  face.pinnedPersonId = targetPersonId;
  face.personId = targetPersonId;

  if (oldPersonId && oldPersonId !== targetPersonId) {
    const oldPerson = index.persons.find((item) => item.id === oldPersonId);
    if (oldPerson) {
      const remainingFaces = index.faces.filter((item) => item.personId === oldPersonId);
      if (!remainingFaces.length) {
        retirePersonWithoutFaces(index, oldPerson);
        const faceFile = path.join(FACES_DIR, `${oldPersonId}.jpg`);
        try {
          if (fs.existsSync(faceFile)) fs.unlinkSync(faceFile);
        } catch {
          // best-effort — see rejectFace's identical comment above
        }
      } else {
        const remainingUrls = new Set([
          ...remainingFaces.map((item) => item.mediaUrl),
          ...linkedMediaUrls(oldPerson),
        ]);
        oldPerson.mediaUrls = (oldPerson.mediaUrls || []).filter(
          (url) => url !== face.mediaUrl || remainingUrls.has(url),
        );
        recomputePersonFromFaces(oldPerson, remainingFaces);
      }
    }
  }

  if (face.mediaUrl && !(target.mediaUrls || []).includes(face.mediaUrl)) {
    target.mediaUrls = [...(target.mediaUrls || []), face.mediaUrl];
  }
  const targetFaces = index.faces.filter((item) => item.personId === targetPersonId);
  recomputePersonFromFaces(target, targetFaces);

  saveIndex(index);
  return true;
}

// Clears a manual reassignment — "let clustering decide again" — without
// itself reclustering anything: the face keeps its current personId until
// the next rescan actually reruns rebuildPersons(), same as any other
// already-clustered face. Without this, a wrong reassignFace() call would
// be permanent (see rebuildPersons: only unpinned faces ever get
// reclustered).
function unpinFace(faceId) {
  const index = loadIndex();
  const face = (index.faces || []).find((item) => item.id === faceId);
  if (!face || !face.pinnedPersonId) return false;
  face.pinnedPersonId = null;
  saveIndex(index);
  return true;
}

// Manually overrides a person's cover thumbnail (person.faceUrl) to this
// specific face detection — see the cover-photo-manual-override memory this
// closes: rebuildPersons()'s auto-pick (highest quality score, or largest
// same-looking sub-cluster for a handle-keyed person) has no direct lever
// when it picks a blurry frame or an off-angle crop. Toggle, not set-only —
// calling this again on the face that's already this person's pinned cover
// clears the override and reverts to the auto-pick, same UX as a favorite
// star. Persisted as person.pinnedCoverFaceId, checked by copyBestCrop()
// everywhere a person's faceUrl gets (re)computed, so it survives every
// future rescan the same way pinnedPersonId does. Returns the new pinned
// state ({ ok: true, cover: true|false }), or { ok: false } for an unknown
// face or a face with no personId (mid-rebuild transient, not user-facing).
function setFaceCover(faceId) {
  const index = loadIndex();
  const face = (index.faces || []).find((item) => item.id === faceId);
  if (!face || !face.personId) return { ok: false };
  const person = (index.persons || []).find((item) => item.id === face.personId);
  if (!person) return { ok: false };

  const wasCover = person.pinnedCoverFaceId === faceId;
  person.pinnedCoverFaceId = wasCover ? null : faceId;

  const personFaces = index.faces.filter((item) => item.personId === person.id);
  person.faceUrl = copyBestCrop(person.id, personFaces, !wasCover && face);
  saveIndex(index);
  return { ok: true, cover: !wasCover };
}

// Deletes one media file's on-disk bytes plus everything face-index.json
// knows about it: its face detections, its membership in any person's
// mediaUrls, and (when removing it leaves a person with zero faces left)
// the person itself — mirroring deletePerson's crop cleanup. A person that
// still has other faces just gets its centroid/confidence/faceUrl
// recomputed from what remains, same as mergePerson does.
// Core deletion logic applied to a pre-loaded index. Returns
// { ok, rel } on success or { ok: false, status, error } on failure.
// Does NOT call loadIndex/saveIndex — the caller manages the index
// lifecycle so that batch callers can load once and persist once.
function deleteMediaFileFromIndex(mediaUrl, index) {
  const normalized = normalizeMediaUrl(mediaUrl);
  if (!normalized) return { ok: false, status: 400, error: 'invalid media url' };

  const absPath = mediaUrlToPath(normalized);
  if (!absPath) return { ok: false, status: 400, error: 'invalid media url' };
  try {
    if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: `Could not delete file: ${err.message}`,
    };
  }

  const rel = normalized.slice('/media-files/'.length);
  const hash = mediaHash(rel);

  const removedFaces = (index.faces || []).filter((face) => face.mediaUrl === normalized);
  index.faces = (index.faces || []).filter((face) => face.mediaUrl !== normalized);
  index.indexed = (index.indexed || []).filter((h) => h !== hash);
  index.indexedUrls = (index.indexedUrls || []).filter((url) => url !== normalized);
  index.favorites = (index.favorites || []).filter((url) => url !== normalized);

  const remainingCropUrls = new Set(index.faces.map((face) => face.cropUrl).filter(Boolean));
  for (const face of removedFaces) {
    if (!face.cropUrl || remainingCropUrls.has(face.cropUrl)) continue;
    try {
      const cropPath = path.join(FACES_DIR, face.cropUrl.split('/').pop());
      if (fs.existsSync(cropPath)) fs.unlinkSync(cropPath);
    } catch {
      // best-effort — see comment above
    }
  }

  for (const person of [...(index.persons || [])]) {
    if (!(person.mediaUrls || []).includes(normalized)) continue;
    person.mediaUrls = person.mediaUrls.filter((url) => url !== normalized);
    if (person.linkedMediaUrls)
      person.linkedMediaUrls = person.linkedMediaUrls.filter((url) => url !== normalized);
    const remainingFaces = index.faces.filter((face) => face.personId === person.id);
    if (!remainingFaces.length) {
      retirePersonWithoutFaces(index, person);
      const faceFile = path.join(FACES_DIR, `${person.id}.jpg`);
      try {
        if (fs.existsSync(faceFile)) fs.unlinkSync(faceFile);
      } catch {
        // best-effort — must not stop saveIndex(index) below from
        // persisting the person/face cleanup already computed
      }
      continue;
    }
    person.faceCount = remainingFaces.length;
    person.centroid = centroid(
      remainingFaces.map((face) => face.embedding),
      remainingFaces.map((face) => face.qualityScore),
    );
    person.lookShare = computeLookShare(remainingFaces);
    // Same as rejectFace() above — a pin pointing at one of this file's
    // now-deleted faces would otherwise dangle.
    if (
      person.pinnedCoverFaceId &&
      !remainingFaces.some((face) => face.id === person.pinnedCoverFaceId)
    ) {
      person.pinnedCoverFaceId = null;
    }
    person.faceUrl = copyBestCrop(
      person.id,
      remainingFaces,
      person.pinnedCoverFaceId &&
        remainingFaces.find((face) => face.id === person.pinnedCoverFaceId),
    );
  }

  return { ok: true, rel };
}

// Removing faces changes only those faces and the people they belong to, so the
// slices below hold just those people with all of their faces. Parsing and
// saving every stored embedding instead took 15 s to delete 17 files on a
// 33k-face library (RC-121). A slice is null when the whole index is needed.
function loadSliceIndex() {
  const index = loadIndex(['persons', 'favorites']);
  return index.needsRebuild || !sqliteStore.readFaceIndex([]) ? null : index;
}

// A crop named after its own face cannot be in use by another one. Any other
// name could be, and finding out takes every face.
function ownsCrop(face) {
  return !face.cropUrl || face.cropUrl.endsWith(`/${face.id}.jpg`);
}

function loadRejectionSlice(faceId) {
  const row = sqliteStore.readFaceIndexEntity('faces', faceId);
  const [face] = loadFaces(row ? [row] : []);
  const index = face && ownsCrop(face) ? loadSliceIndex() : null;
  if (!index) return null;
  const personIds = face.personId ? [face.personId] : [];
  index.faces = face.personId ? loadFaces(sqliteStore.readFacesOf([], personIds)) : [face];
  return { index, personIds };
}

function loadDeletionSlice(urls) {
  const index = loadSliceIndex();
  if (!index) return null;
  const mediaUrls = new Set(urls.map(normalizeMediaUrl).filter(Boolean));
  const personIds = index.persons
    .filter((person) => person.mediaUrls.some((url) => mediaUrls.has(url)))
    .map((person) => person.id);
  index.faces = loadFaces(sqliteStore.readFacesOf([...mediaUrls], personIds));
  if (!index.faces.every((face) => !mediaUrls.has(face.mediaUrl) || ownsCrop(face))) return null;
  return { index, personIds };
}

function saveIndexSlice({ index, personIds }, removeFaces) {
  sqliteStore.transaction(() => {
    vaultStore.captureIndexedMedia(index.persons, MEDIA_ROOT);
    removeFaces();
    for (const id of personIds) {
      const person = index.persons.find((item) => item.id === id);
      if (person)
        sqliteStore.updateFaceIndexEntity('persons', id, (entry) =>
          Object.assign(entry, person, { centroid: serialiseVector(person.centroid) }),
        );
      else sqliteStore.removeFaceIndexEntity('persons', id);
    }
    sqliteStore.patchFaceIndex({
      indexed: index.indexed,
      indexedUrls: index.indexedUrls,
      favorites: index.favorites,
      lastIndexed: index.lastIndexed || Math.floor(Date.now() / 1000),
    });
  });
}

function deleteFromIndex(urls) {
  const slice = loadDeletionSlice(urls);
  const index = slice ? slice.index : loadIndex();
  const facesBefore = index.faces;
  const results = urls.map((url) => deleteMediaFileFromIndex(url, index));
  const deletedUrls = urls.filter((_, i) => results[i].ok).map(normalizeMediaUrl);
  if (deletedUrls.length) {
    sqliteStore.transaction(() => {
      // A Vault file goes to the trash and can be restored under the same name.
      const files = vaultStore.decorate(deletedUrls.map((url) => ({ url })));
      const [restorable, gone] = [true, false].map(
        (vaulted) =>
          new Set(files.filter((file) => Boolean(file.vaultId) === vaulted).map(({ url }) => url)),
      );
      faceCorrections.forgetFiles(gone);
      faceCorrections.rememberDropped(
        facesBefore.filter((face) => restorable.has(face.mediaUrl)),
        index.persons,
      );
      if (slice) saveIndexSlice(slice, () => sqliteStore.removeFacesOfMedia(deletedUrls));
      // See saveIndexFields(): the full scan drops the deleted files itself.
      else if (index.needsRebuild) saveIndexFields(index, ['favorites']);
      else saveIndex(index);
    });
  }
  return results;
}

function deleteMediaFile(mediaUrl) {
  const normalized = normalizeMediaUrl(mediaUrl);
  if (!normalized) return { ok: false, status: 400, error: 'invalid media url' };

  const absPath = mediaUrlToPath(normalized);
  if (!absPath) return { ok: false, status: 400, error: 'invalid media url' };

  return deleteFromIndex([mediaUrl])[0];
}

// Batch delete: delete multiple media files at once. Loads the
// affected part of the face index once, applies each URL's deletion
// to it in turn, and persists the changes once after all deletions
// complete. Each URL is processed independently so one invalid URL
// does not abort the whole batch.
function deleteMediaFiles(urls) {
  if (!Array.isArray(urls) || !urls.length) {
    return { ok: false, status: 400, error: 'urls array required' };
  }
  const results = deleteFromIndex(urls).map((result, i) => ({ url: urls[i], ...result }));
  const deleted = results.filter((result) => result.ok).length;
  return { ok: true, deleted, total: urls.length, results };
}

function linkPersonJid(id, jid) {
  const index = loadIndex(['persons'], id);
  if (!index.persons.some((person) => person.id === id)) return false;
  return sqliteStore.updateFaceIndexEntity('persons', id, (person) => {
    person.jid = jid;
  });
}

function getFavorites() {
  const index = loadIndex(['favorites']);
  return index.favorites || [];
}

// Returns null for an invalid mediaUrl — distinct from `false`, which means
// a *valid* URL was just unfavorited. The caller (faceRoutes) needs to tell
// those apart to 400 on bad input instead of reporting it as a successful
// removal.
function toggleFavorite(mediaUrl) {
  const normalized = normalizeMediaUrl(mediaUrl);
  if (!normalized) return null;
  const index = loadIndex(['favorites']);
  const favorites = index.favorites || [];
  const idx = favorites.indexOf(normalized);
  if (idx >= 0) {
    favorites.splice(idx, 1);
  } else {
    favorites.push(normalized);
  }
  index.favorites = favorites;
  saveIndexFields(index, ['favorites']);
  return favorites.includes(normalized); // true = now favorited, false = unfavorited
}

function isFavorite(mediaUrl) {
  const normalized = normalizeMediaUrl(mediaUrl);
  if (!normalized) return false;
  const index = loadIndex(['favorites']);
  return (index.favorites || []).includes(normalized);
}

// Returns favorite mediaUrls. Caller (faceRoutes) enriches with metadata
// from mediaMeta.getAllMediaMeta().
function getFavoriteMedia() {
  return getFavorites();
}

// Person-level favorites — a separate list (index.favoritePersons) from the
// media favorites above, same durability treatment (preserved across
// rebuildPersons()/pruneMissingMedia() in buildIndex(), never wiped by a
// rescan). Unlike toggleFavorite() above, this validates the id against a
// real person — an unknown id returns null (invalid), distinct from
// `false` (a real person just unfavorited), so the caller can 404 instead
// of reporting a successful toggle on nothing.
function getFavoritePersonIds() {
  const index = loadIndex(['favoritePersons']);
  return index.favoritePersons || [];
}

function toggleFavoritePerson(id) {
  if (!id) return null;
  const index = loadIndex(['persons', 'favoritePersons'], id);
  if (!(index.persons || []).some((p) => p.id === id)) return null;
  const favoritePersons = index.favoritePersons || [];
  const idx = favoritePersons.indexOf(id);
  if (idx >= 0) {
    favoritePersons.splice(idx, 1);
  } else {
    favoritePersons.push(id);
  }
  index.favoritePersons = favoritePersons;
  saveIndexFields(index, ['favoritePersons']);
  return favoritePersons.includes(id); // true = now favorited, false = unfavorited
}

/**
 * Ids of the people that own any of these TikTok handles: their identity
 * handle, a handle merged into them, or a handle their faces came from.
 * Case and a leading @ are ignored. Handle-first only; face clustering
 * never decides this (Send to Telegram's auto-send relies on that, RC-115).
 */
function personIdsForHandles(handles) {
  const key = (handle) =>
    typeof handle === 'string' ? handle.trim().replace(/^@/, '').toLowerCase() : '';
  const wanted = new Set((handles || []).map(key).filter(Boolean));
  if (!wanted.size) return [];
  const index = loadIndex(['persons']);
  return (index.persons || [])
    .filter((person) =>
      [
        person.identityHandle,
        ...(person.mergedHandleAliases || []),
        ...(person.sourceHandles || []),
      ]
        .map(key)
        .some((handle) => wanted.has(handle)),
    )
    .map((person) => person.id);
}

function isFavoritePerson(id) {
  if (!id) return false;
  const index = loadIndex(['favoritePersons']);
  return (index.favoritePersons || []).includes(id);
}

// Saved collections are deliberately stored alongside the other durable
// library decisions (favorites, ignored review pairs) so copying
// ROLLCALL_DATA_DIR carries a user's curation with their face index.
function getSavedCollections() {
  const index = loadIndex(['savedCollections']);
  return index.savedCollections || [];
}

function collectionDetails(name, filters) {
  const label = typeof name === 'string' ? name.trim() : '';
  if (!label || label.length > 80 || !filters || typeof filters !== 'object') return null;
  const search = typeof filters.search === 'string' ? filters.search.trim() : '';
  const tag = typeof filters.tag === 'string' ? filters.tag : null;
  const coverage = ['faces', 'no-faces', 'unscanned'].includes(filters.coverage)
    ? filters.coverage
    : null;
  const sort = ['date-desc', 'date-asc', 'added', 'name', 'size-desc', 'size-asc'].includes(
    filters.sort,
  )
    ? filters.sort
    : 'date-desc';
  const isSize = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  return {
    name: label,
    filters: {
      search,
      tag,
      coverage,
      vault: ['vaulted', 'unvaulted'].includes(filters.vault) ? filters.vault : null,
      type: ['image', 'video'].includes(filters.type) ? filters.type : null,
      sort,
      ...(isSize(filters.minMb) && { minMb: filters.minMb }),
      ...(isSize(filters.maxMb) && { maxMb: filters.maxMb }),
      ...(['today', 'week', 'month', 'older', 'on-this-day'].includes(filters.date)
        ? { date: filters.date }
        : {}),
    },
  };
}

function saveCollection(name, filters) {
  const details = collectionDetails(name, filters);
  if (!details) return null;
  const index = loadIndex(['savedCollections']);
  const collection = {
    id: newId('collection'),
    ...details,
    createdAt: new Date().toISOString(),
  };
  index.savedCollections = [...(index.savedCollections || []), collection];
  saveIndexFields(index, ['savedCollections']);
  return collection;
}

function updateSavedCollection(id, name, filters) {
  if (typeof id !== 'string' || !id) return false;
  const details = collectionDetails(name, filters);
  if (!details) return null;
  const index = loadIndex(['savedCollections']);
  const collection = (index.savedCollections || []).find((item) => item.id === id);
  if (!collection) return false;
  Object.assign(collection, details);
  saveIndexFields(index, ['savedCollections']);
  return collection;
}

function deleteSavedCollection(id) {
  if (typeof id !== 'string' || !id) return false;
  const index = loadIndex(['savedCollections']);
  const before = (index.savedCollections || []).length;
  index.savedCollections = (index.savedCollections || []).filter(
    (collection) => collection.id !== id,
  );
  if (index.savedCollections.length === before) return false;
  saveIndexFields(index, ['savedCollections']);
  return true;
}

function mediaReferences(index) {
  return new Set([
    ...(index.indexedUrls || []),
    ...(index.faces || []).map((face) => face.mediaUrl),
    ...(index.persons || []).flatMap((person) => person.mediaUrls || []),
  ]);
}

function integrityInventory() {
  const references = mediaReferences(loadIndex(['faces', 'persons']));
  const paths = new Set([...references].map(vaultStore.relFromUrl).filter(Boolean));
  for (const rel of Object.keys(require('./mediaMeta').getAllMediaMeta())) paths.add(rel);
  // Active Vault uploads carry the digest recorded at ingestion. Duplicate
  // scanner caches can be refreshed from damaged files and are never trusted.
  return [...Array.from(paths, (storageName) => ({ storageName })), ...vaultStore.list()];
}

// Reconciliation repairs stale index references without running face detection.
function reconcileLibrary(files, repair = false, options = {}) {
  if (repair && status.running)
    throw new Error('Wait for face indexing to finish before repairing.');
  const index = loadIndex();
  const disk = new Set(files.map((file) => file.url));
  const references = mediaReferences(index);
  const populated = new Set(files.map((file) => path.posix.dirname(file.url)));
  const includeRemovedFolders = options.includeRemovedFolders === true;
  // Folders with no media left: removed on purpose or an unmounted nested
  // volume. Their references are repaired only when the preview included them.
  const removedFolders = new Map();
  let unavailable = false;
  const missing = [...references].filter((url) => {
    const location = mediaUrlToPath(url);
    if (!location) return true;
    try {
      fs.statSync(location);
      return false;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        unavailable = true;
        return false;
      }
      const folder = path.posix.dirname(url);
      if (populated.has(folder)) return true;
      removedFolders.set(folder, (removedFolders.get(folder) || 0) + 1);
      return includeRemovedFolders;
    }
  });
  const indexed = new Set(index.indexedUrls || []);
  const unindexed = [...disk].filter((url) => !indexed.has(url));
  const report = {
    missing,
    unindexed,
    diskCount: disk.size,
    indexedCount: indexed.size,
    removedFolders: Array.from(removedFolders, ([folder, count]) => ({ folder, count })),
    includeRemovedFolders,
  };
  const missingSet = new Set(missing);
  report.affectedPeople = (index.persons || [])
    .filter((person) => (person.mediaUrls || []).some((url) => missingSet.has(url)))
    .map((person) => ({
      id: person.id,
      name: person.name,
      removed:
        !index.faces.some(
          (face) => face.personId === person.id && !missingSet.has(face.mediaUrl),
        ) && linkedMediaUrls(person).every((url) => missingSet.has(url)),
    }));
  report.blockedReason =
    disk.size === 0 && references.size > 0
      ? 'Library is empty; verify the media mount before repairing.'
      : unavailable
        ? 'Verify unavailable storage before repairing.'
        : null;
  report.largeRepair = references.size > 0 && missing.length / references.size >= 0.25;
  report.previewDigest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        missing: [...missing].sort(),
        disk: [...disk].sort(),
        assignments: indexAssignmentStamp(index),
        removedFolders: [...removedFolders.keys()].sort(),
        includeRemovedFolders,
      }),
    )
    .digest('hex');
  if (repair) {
    if (report.blockedReason) throw new Error(report.blockedReason);
    if (options.previewDigest !== report.previewDigest)
      throw new Error('Library changed or preview missing. Inspect again before repairing.');
    if (report.largeRepair && options.confirmLargeRepair !== true)
      throw new Error('Confirm the large repair explicitly.');
    const backupDir = path.join(DATA_DIR, 'reconciliation-backups');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const backupName = `${newId('repair')}.sqlite`;
    require('./storageRecovery').backup(
      sqliteStore.DB_FILE,
      path.join(backupDir, backupName),
      true,
    );
    report.backup = backupName;
    // Recheck existence at application time; never delete library files.
    const facesBefore = index.faces;
    const personsBefore = index.persons;
    if (pruneMissingMedia(index, missingSet)) {
      const kept = new Set(index.faces);
      const survivors = new Set(index.persons.map((person) => person.id));
      index.favoritePersons = (index.favoritePersons || []).filter((id) => survivors.has(id));
      const operation = {
        id: newId('operation'),
        type: 'library_repair',
        createdAt: new Date().toISOString(),
        missingCount: missing.length,
        affectedPeople: report.affectedPeople,
        backup: backupName,
      };
      sqliteStore.transaction(() => {
        sqliteStore.set('operation-history', operation, operation.id);
        faceCorrections.rememberDropped(
          facesBefore.filter((face) => !kept.has(face)),
          personsBefore,
        );
        saveIndex(index);
      });
    }
    report.repaired = true;
  }
  return report;
}

function getStatus() {
  return {
    ...status,
    sidecarUrl: faceSidecar.normalizeUrl(config.ROLLCALL_SIDECAR_URL),
    model: MODEL,
    version: INDEX_VERSION,
  };
}

module.exports = {
  buildIndex,
  getPersons,
  setPersonQualityReviewed,
  getFaceCoverage,
  getAlbumFaces,
  getDuplicatePersonSuggestions,
  getMergeSuggestions,
  getMatchEvidence,
  getMixedGroups,
  getSeenTogether,
  getSplitSuggestions,
  limitPersonFaces,
  keepFaces,
  splitPerson,
  dismissDuplicatePersonSuggestion,
  renamePerson,
  createPerson,
  linkPersonMedia,
  linkAccountMedia,
  unlinkPersonMedia,
  mergePerson,
  deletePerson,
  getPersonWithFaces,
  resolvePersonPath,
  rejectFace,
  reassignFace,
  unpinFace,
  setFaceCover,
  deleteMediaFile,
  deleteMediaFiles,
  linkPersonJid,
  getStatus,
  reconcileLibrary,
  integrityInventory,
  getOperationHistory,
  getFavorites,
  toggleFavorite,
  isFavorite,
  getFavoriteMedia,
  getFavoritePersonIds,
  toggleFavoritePerson,
  isFavoritePerson,
  personIdsForHandles,
  getSavedCollections,
  saveCollection,
  updateSavedCollection,
  deleteSavedCollection,
  FACES_DIR,
  computePersonConfidence,
  computeFaceQualityScore,
  _private: {
    cropBox,
    bestCrop,
    extractFrame,
    mediaUrlToPath,
    writeFaceCrop,
    groupByLook,
    groupByLookAsync,
    copyBestCrop,
    loadIndex,
    saveIndex,
    euclidean,
    centroid,
    normalizeMediaUrl,
    // Exposed for scripts/resplit-persons.js — the one-time handle-first-
    // identity migration needs to re-derive persons from the *current*
    // index alone (no new face detection), which buildIndex() doesn't
    // offer a path to: it only calls rebuildPersons() when something new
    // was actually detected/scanned (see its own detectedAny/startingOver
    // gate). Not part of the public API — a host app has no reason to call
    // this directly outside that migration.
    rebuildPersons,
  },
};
