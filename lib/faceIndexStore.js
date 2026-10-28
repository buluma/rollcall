'use strict';

// Preserve the faceIndexer's snapshot API, but store and update each entity
// independently. Migration leaves the original json_store row as a recovery copy.
function createFaceIndexStore(db) {
  const fields = ['faces', 'persons', 'favorites', 'favoritePersons', 'savedCollections'];
  const tables = new Map(fields.map((field) => [field, `rollcall_index_${field}`]));
  db.exec(
    'CREATE TABLE IF NOT EXISTS rollcall_index_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)',
  );
  for (const table of tables.values())
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${table} (entry_key TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, value TEXT NOT NULL)`,
    );
  // Keep person detail reads proportional to that person's detections.
  const personExpression = "CASE WHEN json_valid(value) THEN json_extract(value, '$.personId') END";
  db.exec(
    `CREATE INDEX IF NOT EXISTS rollcall_faces_person ON rollcall_index_faces (${personExpression})`,
  );
  const metaRead = db.prepare('SELECT value FROM rollcall_index_metadata WHERE id = 1');
  const metaWrite = db.prepare(
    'INSERT INTO rollcall_index_metadata VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value WHERE value <> excluded.value',
  );
  const statements = new Map(
    [...tables].map(([field, table]) => [
      field,
      {
        read: db.prepare(`SELECT entry_key, ordinal, value FROM ${table} ORDER BY ordinal`),
        keys: db.prepare(`SELECT entry_key FROM ${table}`),
        one: db.prepare(`SELECT value FROM ${table} WHERE entry_key = ?`),
        update: db.prepare(`UPDATE ${table} SET value = ? WHERE entry_key = ? AND value <> ?`),
        write: db.prepare(
          `INSERT INTO ${table} VALUES (?, ?, ?) ON CONFLICT(entry_key) DO UPDATE SET ordinal = excluded.ordinal, value = excluded.value WHERE ordinal <> excluded.ordinal OR value <> excluded.value`,
        ),
        remove: db.prepare(`DELETE FROM ${table} WHERE entry_key = ?`),
        clear: db.prepare(`DELETE FROM ${table}`),
      },
    ]),
  );
  const personFaces = db.prepare(
    `SELECT value FROM rollcall_index_faces WHERE ${personExpression} = ? ORDER BY ordinal`,
  );
  const personFaceDetails = db.prepare(
    `SELECT
      json_extract(value, '$.id') AS id,
      json_extract(value, '$.personId') AS personId,
      json_extract(value, '$.cropUrl') AS cropUrl,
      json_extract(value, '$.mediaUrl') AS mediaUrl,
      json_extract(value, '$.sourceHandle') AS sourceHandle,
      json_extract(value, '$.qualityScore') AS qualityScore,
      json_extract(value, '$.pinnedPersonId') AS pinnedPersonId
    FROM rollcall_index_faces
    WHERE ${personExpression} = ?
      AND CASE
        WHEN json_valid(value) THEN CASE
          WHEN json_type(value, '$.embedding') = 'array'
            AND json_array_length(value, '$.embedding') = 512
          THEN NOT EXISTS (
            SELECT 1 FROM json_each(value, '$.embedding') AS vector
            WHERE vector.type NOT IN ('integer', 'real')
              OR abs(vector.value) > 3.4028234663852886e38
          )
          ELSE 0
        END
        ELSE 0
      END
    ORDER BY ordinal`,
  );
  const allPersonFaceDetails = db.prepare(
    `SELECT
      json_extract(value, '$.id') AS id,
      json_extract(value, '$.personId') AS personId,
      json_extract(value, '$.cropUrl') AS cropUrl,
      json_extract(value, '$.mediaUrl') AS mediaUrl,
      json_extract(value, '$.sourceHandle') AS sourceHandle,
      json_extract(value, '$.qualityScore') AS qualityScore,
      json_extract(value, '$.pinnedPersonId') AS pinnedPersonId
    FROM rollcall_index_faces
    WHERE CASE
      WHEN json_valid(value) THEN CASE
        WHEN json_type(value, '$.embedding') = 'array'
          AND json_array_length(value, '$.embedding') = 512
        THEN NOT EXISTS (
          SELECT 1 FROM json_each(value, '$.embedding') AS vector
          WHERE vector.type NOT IN ('integer', 'real')
            OR abs(vector.value) > 3.4028234663852886e38
        )
        ELSE 0
      END
      ELSE 0
    END
    ORDER BY ordinal`,
  );
  const faceMediaUrls = db.prepare(
    `SELECT mediaUrl FROM (
      SELECT json_extract(value, '$.mediaUrl') AS mediaUrl, MIN(ordinal) AS first_ordinal
      FROM rollcall_index_faces
      WHERE CASE
        WHEN json_valid(value) THEN CASE
          WHEN json_type(value, '$.embedding') = 'array'
            AND json_array_length(value, '$.embedding') = 512
          THEN NOT EXISTS (
            SELECT 1 FROM json_each(value, '$.embedding') AS vector
            WHERE vector.type NOT IN ('integer', 'real')
              OR abs(vector.value) > 3.4028234663852886e38
          )
          ELSE 0
        END
        ELSE 0
      END
      GROUP BY mediaUrl
    ) ORDER BY first_ordinal`,
  );
  const read = db.transaction((selected = fields, personId) => {
    const meta = metaRead.get();
    if (!meta) return undefined;
    const value = JSON.parse(meta.value);
    for (const field of selected) {
      const statement = statements.get(field);
      if (!statement) throw new Error(`Unknown face-index field: ${field}`);
      let rows;
      if (personId !== undefined && field === 'persons') {
        const row = statement.one.get(String(personId));
        rows = row ? [row] : [];
      } else if (personId !== undefined && field === 'faces') rows = personFaces.all(personId);
      else rows = statement.read.all();
      value[field] = rows.map((row) => JSON.parse(row.value));
    }
    return value;
  });
  function readEntity(field, id) {
    const statement = statements.get(field);
    if (!statement) throw new Error(`Unknown face-index field: ${field}`);
    const row = statement.one.get(String(id));
    return row ? JSON.parse(row.value) : undefined;
  }
  function projectFaceDetails(rows) {
    return rows.map((face) => ({
      id: face.id,
      personId: face.personId,
      cropUrl: face.cropUrl,
      mediaUrl: face.mediaUrl,
      ...(face.sourceHandle ? { sourceHandle: face.sourceHandle } : {}),
      qualityScore: face.qualityScore ?? undefined,
      pinned: Boolean(face.pinnedPersonId),
    }));
  }
  function readPersonFaceDetails(personId) {
    return projectFaceDetails(personFaceDetails.all(personId));
  }
  function readAllPersonFaceDetails() {
    return projectFaceDetails(allPersonFaceDetails.all());
  }
  function readFaceMediaUrls() {
    return faceMediaUrls.all().map((row) => row.mediaUrl);
  }
  function replaceRows(field, entries) {
    const statement = statements.get(field);
    if (!statement) throw new Error(`Unknown face-index field: ${field}`);
    if (!Array.isArray(entries)) throw new Error(`Invalid face-index ${field}`);
    const existing = new Set(statement.keys.all().map((row) => row.entry_key));
    const used = new Set();
    entries.forEach((entry, ordinal) => {
      let key = entry && typeof entry === 'object' && entry.id ? String(entry.id) : String(ordinal);
      if (used.has(key)) key = `${key}:${ordinal}`;
      used.add(key);
      existing.delete(key);
      statement.write.run(key, ordinal, JSON.stringify(entry));
    });
    for (const key of existing) statement.remove.run(key);
  }
  const write = db.transaction((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid face-index snapshot');
    const metadata = { ...value };
    for (const field of fields) {
      if (value[field] !== undefined && !Array.isArray(value[field]))
        throw new Error(`Invalid face-index ${field}`);
      delete metadata[field];
      replaceRows(field, value[field] || []);
    }
    metaWrite.run(JSON.stringify(metadata));
  });
  const patch = db.transaction((changes) => {
    const metadata = read([]);
    if (!metadata) throw new Error('Missing face-index snapshot');
    for (const [field, value] of Object.entries(changes)) {
      if (statements.has(field)) replaceRows(field, value);
      else metadata[field] = value;
    }
    metaWrite.run(JSON.stringify(metadata));
  });
  const updateEntity = db.transaction((field, id, change) => {
    const statement = statements.get(field);
    if (!statement) throw new Error(`Unknown face-index field: ${field}`);
    const row = statement.one.get(String(id));
    if (!row) return false;
    const entry = JSON.parse(row.value);
    if (entry.id !== id) return false;
    change(entry);
    if (entry.id !== id) throw new Error('Cannot change face-index entity identity');
    const encoded = JSON.stringify(entry);
    statement.update.run(encoded, String(id), encoded);
    const metadata = read([]);
    if (!metadata.lastIndexed) {
      metadata.lastIndexed = Math.floor(Date.now() / 1000);
      metaWrite.run(JSON.stringify(metadata));
    }
    return true;
  });
  const clear = db.transaction(() => {
    for (const statement of statements.values()) statement.clear.run();
    db.exec('DELETE FROM rollcall_index_metadata');
  });
  const removeEntity = (field, id) => {
    const statement = statements.get(field);
    if (!statement) throw new Error(`Unknown face-index field: ${field}`);
    statement.remove.run(String(id));
  };
  return {
    read,
    readEntity,
    readPersonFaceDetails,
    readAllPersonFaceDetails,
    readFaceMediaUrls,
    write,
    patch,
    updateEntity,
    removeEntity,
    clear,
  };
}
module.exports = { createFaceIndexStore };
