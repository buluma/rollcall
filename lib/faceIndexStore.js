'use strict';

const { isUnidentifiedPerson } = require('./personIdentity');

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
  // Keep listing which files have faces from parsing every stored embedding.
  const mediaUrlExpression =
    "CASE WHEN json_valid(value) THEN json_extract(value, '$.mediaUrl') END";
  db.exec(
    `CREATE INDEX IF NOT EXISTS rollcall_faces_media ON rollcall_index_faces (${mediaUrlExpression}, ordinal)`,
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
  // Reserve assigned slugs even after deletion, so an old bookmark cannot
  // open a different profile after a merge, deletion or index rebuild. The one
  // exception is the same TikTok identity: an index reset rebuilds every
  // person under a new generated ID, and handle-first identity says a person
  // with the same identityHandle is the same profile, so it reclaims its slug.
  db.exec(`
    CREATE TABLE IF NOT EXISTS rollcall_person_slugs (
      person_id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      identity_handle TEXT
    )
  `);
  if (
    !db
      .prepare('PRAGMA table_info(rollcall_person_slugs)')
      .all()
      .some((column) => column.name === 'identity_handle')
  )
    db.exec('ALTER TABLE rollcall_person_slugs ADD COLUMN identity_handle TEXT');
  db.exec(
    'CREATE INDEX IF NOT EXISTS rollcall_person_slugs_identity ON rollcall_person_slugs (identity_handle)',
  );
  const slugById = db.prepare('SELECT slug FROM rollcall_person_slugs WHERE person_id = ?');
  const idBySlug = db.prepare('SELECT person_id FROM rollcall_person_slugs WHERE slug = ?');
  const insertSlug = db.prepare('INSERT INTO rollcall_person_slugs VALUES (?, ?, ?)');
  const slugsByIdentity = db.prepare(
    'SELECT person_id FROM rollcall_person_slugs WHERE identity_handle = ? ORDER BY rowid',
  );
  const reclaimSlug = db.prepare(
    'UPDATE rollcall_person_slugs SET person_id = ? WHERE person_id = ?',
  );
  const recordIdentity = db.prepare(
    'UPDATE rollcall_person_slugs SET identity_handle = ? WHERE person_id = ? AND identity_handle IS NULL',
  );
  const personRows = statements.get('persons');
  const getPersonSlug = (id) => slugById.get(id)?.slug ?? null;
  const identityOf = (person) =>
    typeof person?.identityHandle === 'string' && person.identityHandle
      ? person.identityHandle
      : null;
  function slugBase(person) {
    if (
      typeof person?.id !== 'string' ||
      typeof person.name !== 'string' ||
      isUnidentifiedPerson(person)
    )
      return '';
    // Cut before trimming so a cut on a separator cannot leave it dangling.
    return person.name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .slice(0, 100)
      .replace(/^[._-]+|[._-]+$/g, '');
  }
  function assignPersonSlug(person) {
    const identity = identityOf(person);
    if (getPersonSlug(person?.id)) {
      if (identity) recordIdentity.run(identity, person.id);
      return;
    }
    if (identity && typeof person.id === 'string') {
      const orphan = slugsByIdentity
        .all(identity)
        .find((row) => !personRows.one.get(row.person_id));
      if (orphan) {
        reclaimSlug.run(person.id, orphan.person_id);
        return;
      }
    }
    const base = slugBase(person);
    if (!base) return;
    // Keep the namespace used by generated person IDs available for ID links.
    const prefix = base.startsWith('person_') ? `profile-${base}` : base;
    let slug = prefix;
    for (let suffix = 2; idBySlug.get(slug) || personRows.one.get(slug); suffix++)
      slug = `${prefix}-${suffix}`;
    insertSlug.run(person.id, slug, identity);
  }
  const missingSlugs = db.prepare(`
    SELECT p.value FROM rollcall_index_persons p
    LEFT JOIN rollcall_person_slugs s ON s.person_id = p.entry_key
    WHERE s.person_id IS NULL AND json_valid(p.value) ORDER BY p.ordinal, p.entry_key
  `);
  const backfillSlugs = db.transaction(() => {
    for (const row of missingSlugs.all()) assignPersonSlug(JSON.parse(row.value));
  });
  // Every process that requires sqliteStore opens this store. Only take the
  // write lock when a person would actually get a slug, so a script or second
  // process does not fail with "database is locked" while the server writes.
  // Unidentified persons never get one, so they alone must not trigger it.
  if (missingSlugs.all().some((row) => slugBase(JSON.parse(row.value)))) backfillSlugs.immediate();

  function resolvePersonPath(segment) {
    const id = personRows.one.get(segment) ? segment : idBySlug.get(segment)?.person_id;
    if (!id || (id !== segment && !personRows.one.get(id))) return null;
    return { id, slug: getPersonSlug(id) };
  }
  const personFaces = db.prepare(
    `SELECT value FROM rollcall_index_faces WHERE ${personExpression} = ? ORDER BY ordinal`,
  );
  const faceMediaUrls = db.prepare(
    `SELECT ${mediaUrlExpression} AS url FROM rollcall_index_faces GROUP BY url ORDER BY MIN(ordinal)`,
  );
  // Distinct media URLs with a stored face, in index order. A row without a
  // readable URL is listed as null.
  const listFaceMediaUrls = () => faceMediaUrls.all().map((row) => row.url);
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
    if (field === 'persons') for (const entry of entries) assignPersonSlug(entry);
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
    if (field === 'persons') assignPersonSlug(entry);
    const metadata = read([]);
    if (!metadata.lastIndexed) {
      metadata.lastIndexed = Math.floor(Date.now() / 1000);
      metaWrite.run(JSON.stringify(metadata));
    }
    return true;
  });
  const readEntity = (field, id) => {
    const statement = statements.get(field);
    if (!statement) throw new Error(`Unknown face-index field: ${field}`);
    const row = statement.one.get(String(id));
    const entry = row ? JSON.parse(row.value) : null;
    return entry?.id === id ? entry : null;
  };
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
    listFaceMediaUrls,
    readEntity,
    write,
    patch,
    updateEntity,
    removeEntity,
    clear,
    getPersonSlug,
    resolvePersonPath,
  };
}
module.exports = { createFaceIndexStore };
