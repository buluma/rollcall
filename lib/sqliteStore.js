'use strict';

// All durable JSON-shaped state lives in this small key/value layer. Keeping
// the module APIs unchanged makes the storage migration boring for callers,
// while SQLite gives us one durable file and atomic writes across stores.
const fs = require('fs');
const path = require('path');
// Bun 1.4.2 cannot load better-sqlite3's native addon. Both drivers use the
// same on-disk SQLite format, so keep the Node driver for embedded consumers.
const isBun = Boolean(process.versions.bun);
const Database = isBun ? require('bun:sqlite').Database : require('better-sqlite3');
const config = require('./config');

const DATA_DIR = config.DATA_DIR || path.join(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'rollcall.sqlite');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(DB_FILE);
// Wait for another process (a script, a backup) to release its lock instead of
// failing at once. Bun's driver defaults to 0; this is better-sqlite3's default.
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS json_store (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (namespace, key)
  )
`);

const readStatement = db.prepare('SELECT value FROM json_store WHERE namespace = ? AND key = ?');
const writeStatement = db.prepare(`
  INSERT INTO json_store (namespace, key, value, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`);
const write = db.transaction((namespace, key, value) => {
  writeStatement.run(namespace, key, JSON.stringify(value), Math.floor(Date.now() / 1000));
});
// PRAGMA data_version changes only when another connection commits, so a
// counter of this connection's own writes completes the picture. Callers that
// reuse a parsed value between requests compare tokens to know it may be stale.
const dataVersionStatement = db.prepare('PRAGMA data_version');
let localWrites = 0;

function changeToken() {
  return `${dataVersionStatement.get().data_version}:${localWrites}`;
}
const faceIndexStore = require('./faceIndexStore').createFaceIndexStore(db);
// Moment Albums (RC-76). Writes count toward changeToken like every other store.
const momentAlbumStore = require('./momentAlbumStore').createMomentAlbumStore(db);
const MOMENT_ALBUM_WRITES = [
  'createAlbum',
  'renameAlbum',
  'deleteAlbum',
  'addEntry',
  'updateEntry',
  'removeEntry',
  'reorderEntries',
];
const momentAlbums = Object.fromEntries(
  Object.entries(momentAlbumStore).map(([name, fn]) => [
    name,
    MOMENT_ALBUM_WRITES.includes(name)
      ? (...args) => {
          localWrites++;
          return fn(...args);
        }
      : fn,
  ]),
);
// Writes do not count toward changeToken(): nothing that is reused depends on them.
const watchPositions = require('./watchPositionStore').createWatchPositionStore(db);
// Albums of picked files (RC-196). The same goes for their writes.
const fileAlbums = require('./fileAlbumStore').createFileAlbumStore(db);
const blockedNamespaces = new Set();

class StorageError extends Error {
  constructor(namespace, cause) {
    super(
      `Cannot read durable storage for ${namespace}; writes are blocked until repair and restart`,
      { cause },
    );
    this.name = 'StorageError';
  }
}

const deleteNamespace = db.prepare('DELETE FROM json_store WHERE namespace = ?');

function get(namespace, key = 'default') {
  try {
    if (namespace === 'face-index' && key === 'default') {
      const normalized = faceIndexStore.read();
      if (normalized !== undefined) return normalized;
    }
    const row = readStatement.get(namespace, key);
    if (!row) return undefined;
    const value = JSON.parse(row.value);
    if (namespace === 'face-index' && key === 'default') faceIndexStore.write(value);
    return value;
  } catch (cause) {
    blockedNamespaces.add(namespace);
    throw new StorageError(namespace, cause);
  }
}

function set(namespace, value, key = 'default') {
  if (blockedNamespaces.has(namespace)) throw new StorageError(namespace);
  localWrites++;
  if (namespace === 'face-index' && key === 'default') {
    // Throws, and so writes nothing, when what is there cannot be read.
    readSharedFaceIndex();
    faceIndexStore.write(value);
  } else write(namespace, key, value);
}

function readFaceIndex(fields, personId) {
  try {
    let value = faceIndexStore.read(fields, personId);
    if (value === undefined && get('face-index') !== undefined)
      value = faceIndexStore.read(fields, personId);
    return value;
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
}

// Whole fields of the face index, with every face from memory (see readShared()
// in lib/faceIndexStore.js). Undefined when there is no index yet.
function readSharedFaceIndex(fields) {
  if (readFaceIndex([]) === undefined) return undefined;
  try {
    return faceIndexStore.readShared(fields);
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
}

// Which files have faces, without parsing the faces. An unreadable row takes
// the full read, so it is reported the same way as in every other face read.
function listFaceMediaUrls() {
  if (!readFaceIndex([])) return [];
  try {
    const urls = faceIndexStore.listFaceMediaUrls();
    if (!urls.includes(null)) return urls;
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
  return readFaceIndex(['faces']).faces.map((face) => face.mediaUrl);
}

// Every face without its embedding. An unreadable row takes the full read, so
// it is reported the same way as in every other face read.
function listFaceBoxes() {
  if (!readFaceIndex([])) return [];
  try {
    const boxes = faceIndexStore.listFaceBoxes();
    if (!boxes.includes(null)) return boxes;
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
  return readFaceIndex(['faces']).faces.map((face) => ({
    ...face,
    embeddingLength: face.embedding?.length ?? null,
  }));
}

// Person id -> the ids of their faces, joined into one text.
function listFaceIdsByPerson() {
  if (!readFaceIndex([])) return new Map();
  try {
    return faceIndexStore.listFaceIdsByPerson();
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
}

// The other people with a face in this person's files, as { person, url } pairs.
function listSharedFiles(personId) {
  if (!readFaceIndex([])) return [];
  try {
    return faceIndexStore.listSharedFiles(personId);
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
}

// One face or person row by id, for per-request checks that must not parse the whole index.
function readFaceIndexEntity(field, id) {
  if (!readFaceIndex([])) return null;
  try {
    return faceIndexStore.readEntity(field, id);
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
}

// The faces in these files or of these people, for changes that must not parse the whole index.
function readFacesOf(mediaUrls, personIds) {
  if (!readFaceIndex([])) return [];
  try {
    return faceIndexStore.readFacesOf(mediaUrls, personIds);
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
}

// Slug reads fail the same way as other face-index reads, so a broken
// database blocks the namespace instead of surfacing a raw SQLite error.
function readSlugs(read) {
  if (blockedNamespaces.has('face-index')) throw new StorageError('face-index');
  try {
    return read();
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
}

function getPersonSlug(id) {
  return readSlugs(() => faceIndexStore.getPersonSlug(id));
}

function resolvePersonPath(segment) {
  return readSlugs(() => faceIndexStore.resolvePersonPath(segment));
}

function patchFaceIndex(changes) {
  if (blockedNamespaces.has('face-index')) throw new StorageError('face-index');
  localWrites++;
  readFaceIndex([]);
  faceIndexStore.patch(changes);
}

function updateFaceIndexEntity(field, id, change) {
  if (blockedNamespaces.has('face-index')) throw new StorageError('face-index');
  localWrites++;
  readFaceIndex([]);
  try {
    return faceIndexStore.updateEntity(field, id, change);
  } catch (cause) {
    blockedNamespaces.add('face-index');
    throw new StorageError('face-index', cause);
  }
}

function removeFaceIndexEntities(field, ids) {
  localWrites++;
  readFaceIndex([]);
  faceIndexStore.removeEntities(field, ids);
}

function remove(namespace, key = null) {
  if (blockedNamespaces.has(namespace)) throw new StorageError(namespace);
  localWrites++;
  if (namespace === 'face-index' && (key === null || key === 'default')) faceIndexStore.clear();
  if (key === null) deleteNamespace.run(namespace);
  else db.prepare('DELETE FROM json_store WHERE namespace = ? AND key = ?').run(namespace, key);
}

function importJson(namespace, file, fallback, parse = JSON.parse) {
  const existing = get(namespace);
  if (existing !== undefined) return existing;
  if (!fs.existsSync(file)) return fallback;

  let value;
  try {
    value = parse(fs.readFileSync(file, 'utf8'));
  } catch (cause) {
    blockedNamespaces.add(namespace);
    throw new StorageError(namespace, cause);
  }

  set(namespace, value);
  const backup = `${file}.migrated`;
  if (!fs.existsSync(backup)) fs.renameSync(file, backup);
  else fs.rmSync(file, { force: true });
  return value;
}

function isHealthy() {
  if (blockedNamespaces.size) return false;
  try {
    db.prepare('SELECT 1').get();
    return true;
  } catch {
    return false;
  }
}

function close() {
  if (db.open) db.close();
}

module.exports = {
  DATA_DIR,
  DB_FILE,
  get,
  read: get,
  set,
  remove,
  importJson,
  close,
  StorageError,
  isHealthy,
  readFaceIndex,
  readSharedFaceIndex,
  listFaceMediaUrls,
  listFaceBoxes,
  listFaceIdsByPerson,
  listSharedFiles,
  readFaceIndexEntity,
  readFacesOf,
  getPersonSlug,
  resolvePersonPath,
  patchFaceIndex,
  updateFaceIndexEntity,
  updatePortraitScores: (personId, scores) => {
    if (blockedNamespaces.has('face-index')) throw new StorageError('face-index');
    localWrites++;
    faceIndexStore.updatePortraitScores(personId, scores);
  },
  removeFaceIndexEntity: (field, id) => removeFaceIndexEntities(field, [id]),
  removeFaceIndexEntities,
  removeFacesOfMedia: (mediaUrls) => {
    localWrites++;
    readFaceIndex([]);
    faceIndexStore.removeFacesOfMedia(mediaUrls);
  },
  transaction: (callback) => {
    localWrites++;
    // Take the write lock up front: SQLite skips the busy timeout when a
    // transaction that has already read asks to write.
    try {
      return db.transaction(callback).immediate();
    } catch (error) {
      // What was read in there, after a write that is now undone, is outdated.
      localWrites++;
      throw error;
    }
  },
  changeToken,
  momentAlbums,
  watchPositions,
  fileAlbums,
  list: (namespace, limit = 50) =>
    db
      .prepare(
        'SELECT value FROM json_store WHERE namespace = ? ORDER BY updated_at DESC, key DESC LIMIT ?',
      )
      .all(namespace, limit)
      .map((row) => JSON.parse(row.value)),
  listAll: (namespace) =>
    db
      .prepare('SELECT value FROM json_store WHERE namespace = ? ORDER BY key')
      .all(namespace)
      .map((row) => JSON.parse(row.value)),
};
