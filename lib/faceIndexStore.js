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
  const metaRead = db.prepare('SELECT value FROM rollcall_index_metadata WHERE id = 1');
  const metaWrite = db.prepare(
    'INSERT INTO rollcall_index_metadata VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value WHERE value <> excluded.value',
  );
  const statements = new Map(
    [...tables].map(([field, table]) => [
      field,
      {
        read: db.prepare(`SELECT entry_key, ordinal, value FROM ${table} ORDER BY ordinal`),
        write: db.prepare(
          `INSERT INTO ${table} VALUES (?, ?, ?) ON CONFLICT(entry_key) DO UPDATE SET ordinal = excluded.ordinal, value = excluded.value WHERE ordinal <> excluded.ordinal OR value <> excluded.value`,
        ),
        remove: db.prepare(`DELETE FROM ${table} WHERE entry_key = ?`),
        clear: db.prepare(`DELETE FROM ${table}`),
      },
    ]),
  );
  function read() {
    const meta = metaRead.get();
    if (!meta) return undefined;
    const value = JSON.parse(meta.value);
    for (const [field, statement] of statements)
      value[field] = statement.read.all().map((row) => JSON.parse(row.value));
    return value;
  }
  const write = db.transaction((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid face-index snapshot');
    const metadata = { ...value };
    for (const [field, statement] of statements) {
      if (value[field] !== undefined && !Array.isArray(value[field]))
        throw new Error(`Invalid face-index ${field}`);
      delete metadata[field];
      const existing = new Set(statement.read.all().map((row) => row.entry_key));
      const used = new Set();
      (value[field] || []).forEach((entry, ordinal) => {
        let key =
          entry && typeof entry === 'object' && entry.id ? String(entry.id) : String(ordinal);
        if (used.has(key)) key = `${key}:${ordinal}`;
        used.add(key);
        existing.delete(key);
        statement.write.run(key, ordinal, JSON.stringify(entry));
      });
      for (const key of existing) statement.remove.run(key);
    }
    metaWrite.run(JSON.stringify(metadata));
  });
  const clear = db.transaction(() => {
    for (const statement of statements.values()) statement.clear.run();
    db.exec('DELETE FROM rollcall_index_metadata');
  });
  return { read, write, clear };
}
module.exports = { createFaceIndexStore };
