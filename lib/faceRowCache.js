'use strict';

// The faces of the index as they are stored, kept in memory between reads
// (RC-206). Reading and parsing all of them blocked every request for seconds
// after each upload. Rows that this process wrote since are read again, and all
// of them after a write by another process.
//
// The embeddings are shared with callers and take most of the space, 2 KB a face.

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/** A stored face with its embedding as a Float32Array, unless that cannot be one. */
function parseFace(text) {
  const face = JSON.parse(text);
  if (Array.isArray(face?.embedding) && face.embedding.every(isNumber))
    face.embedding = Float32Array.from(face.embedding);
  return face;
}

/** Whether both have the same fields with the same values; one that is undefined is not stored. */
function isSame(a, b) {
  for (const key in a) if (!Object.is(a[key], b[key])) return false;
  for (const key in b) if (b[key] !== undefined && a[key] === undefined) return false;
  return true;
}

/**
 * @param {object} db
 * @param {{ read: object, row: object }} statements - of the table with the faces.
 */
function createFaceRowCache(db, statements) {
  const dataVersion = db.prepare('PRAGMA data_version');
  // entry key -> { ordinal, face }, or null before the first read.
  let rows = null;
  // In the order of the index, or null when that has to be worked out again.
  let ordered = null;
  let version;
  // Keys written since they were read. Of a transaction that is still open they
  // stay in here, because it can be rolled back.
  let stale = new Set();

  const toRow = ({ ordinal, value }) => ({ ordinal, face: parseFace(value) });
  const inOrder = (map) => [...map.values()].sort((a, b) => a.ordinal - b.ordinal);

  function readAll() {
    return new Map(statements.read.all().map((row) => [row.entry_key, toRow(row)]));
  }

  function readAgain(map) {
    for (const key of stale) {
      const row = statements.row.get(key);
      if (row) map.set(key, toRow(row));
      else map.delete(key);
    }
  }

  function forget() {
    rows = null;
    ordered = null;
    stale = new Set();
  }

  const isCurrent = () => rows !== null && dataVersion.get().data_version === version;

  return {
    /** The stored faces in order, each a new object. Call it in a transaction. */
    list(isUnsaved) {
      const now = dataVersion.get().data_version;
      if (now !== version) forget();
      if (isUnsaved && (!rows || stale.size)) {
        const seen = rows ? new Map(rows) : readAll();
        if (rows) readAgain(seen);
        return inOrder(seen).map(({ face }) => ({ ...face }));
      }
      if (!rows) {
        rows = readAll();
        version = now;
        stale = new Set();
        ordered = null;
      } else if (stale.size) {
        try {
          readAgain(rows);
        } catch (error) {
          forget();
          throw error;
        }
        stale = new Set();
        ordered = null;
      }
      ordered ??= inOrder(rows);
      return ordered.map(({ face }) => ({ ...face }));
    },

    /** Whether `face` is what the row says already, so that it need not be written. */
    isStored(key, face) {
      const row = !stale.has(key) && rows?.get(key);
      return Boolean(row) && isSame(row.face, face);
    },

    isCurrent,
    /** Notes that this process wrote or removed a row. */
    changed(key) {
      if (rows) stale.add(key);
    },
    forget,
  };
}

module.exports = { createFaceRowCache };
