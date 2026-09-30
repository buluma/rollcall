'use strict';

// Do not import sqliteStore here: opening it creates tables and migrates data.
const fs = require('node:fs');
const path = require('node:path');
const Database = process.versions.bun ? require('bun:sqlite').Database : require('better-sqlite3');
const fields = ['faces', 'persons', 'favorites', 'favoritePersons', 'savedCollections'];
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function open(file, readonly = true) {
  if (!fs.statSync(file).isFile()) throw new Error('Database must be an existing file');
  return readonly ? new Database(file, { readonly: true }) : new Database(file);
}

function faceErrors(value) {
  const errors = [];
  if (!object(value)) return ['face index must be an object'];
  if (!Number.isInteger(value.version) || value.version < 1) errors.push('invalid index version');
  if (typeof value.model !== 'string' || !value.model) errors.push('missing index model');
  if (!Number.isInteger(value.dim) || value.dim < 1) errors.push('invalid embedding dimension');
  for (const field of ['indexed', 'indexedUrls', 'ignoredDuplicatePairs', ...fields]) {
    if (value[field] !== undefined && !Array.isArray(value[field]))
      errors.push(`${field} must be an array`);
  }
  for (const field of fields) {
    if (!Array.isArray(value[field])) continue;
    const ids = new Set();
    for (const [ordinal, entry] of value[field].entries()) {
      const at = `${field}[${ordinal}]`;
      if (field === 'favorites' || field === 'favoritePersons') {
        if (typeof entry !== 'string') errors.push(`${at} must be a string`);
        continue;
      }
      if (!object(entry) || typeof entry.id !== 'string' || !entry.id) {
        errors.push(`${at} has no valid id`);
        continue;
      }
      if (ids.has(entry.id)) errors.push(`${at} has a duplicate id`);
      ids.add(entry.id);
      const vector =
        field === 'faces' ? entry.embedding : field === 'persons' ? entry.centroid : null;
      const optionalCentroid =
        field === 'persons' && (vector == null || (Array.isArray(vector) && vector.length === 0));
      if (
        (field === 'faces' || (field === 'persons' && !optionalCentroid)) &&
        (!Array.isArray(vector) ||
          vector.length !== value.dim ||
          !vector.every((n) => typeof n === 'number' && Number.isFinite(n)))
      )
        errors.push(`${at} has an invalid vector`);
    }
  }
  return errors;
}

function namespaceErrors(namespace, value) {
  if (namespace === 'face-index') return faceErrors(value);
  if (namespace === 'excluded-video-ids')
    return Array.isArray(value) && value.every((id) => typeof id === 'string')
      ? []
      : ['expected an array of video ids'];
  if (namespace === 'vault')
    return object(value) && value.version === 1 && object(value.items)
      ? []
      : ['invalid vault structure'];
  if (['media-meta', 'dedup-hashes', 'dedup-report'].includes(namespace) && !object(value))
    return ['expected a metadata object'];
  return [];
}

function inspectConnection(db) {
  const issues = [];
  const warnings = [];
  const counts = Object.create(null);
  const add = (location, message, warning = false) =>
    (warning ? warnings : issues).push({ location, message });
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.some((row) => Object.values(row)[0] !== 'ok'))
    add('database', 'SQLite integrity check failed');
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  if (!tables.has('json_store')) add('database', 'missing json_store table');
  let metadata;
  if (tables.has('rollcall_index_metadata')) {
    const rows = db.prepare('SELECT id, value FROM rollcall_index_metadata').all();
    if (rows.length > 1 || rows.some((row) => row.id !== 1))
      add('face-index', 'invalid metadata row identity');
    if (rows.length) {
      try {
        metadata = JSON.parse(rows[0].value);
      } catch {
        add('face-index.metadata', 'invalid JSON');
      }
    }
  }
  const normalized =
    tables.has('rollcall_index_metadata') &&
    Boolean(db.prepare('SELECT id FROM rollcall_index_metadata LIMIT 1').get());
  if (tables.has('json_store')) {
    for (const row of db.prepare('SELECT namespace, key, value FROM json_store').all()) {
      counts[row.namespace] = (counts[row.namespace] || 0) + 1;
      const stale = normalized && row.namespace === 'face-index' && row.key === 'default';
      try {
        for (const error of namespaceErrors(row.namespace, JSON.parse(row.value)))
          add(`${row.namespace}:${row.key}`, error, stale);
      } catch {
        add(`${row.namespace}:${row.key}`, 'invalid JSON', stale);
      }
    }
  }
  const snapshot = object(metadata) ? { ...metadata } : null;
  if (normalized && !snapshot && metadata !== undefined)
    add('face-index.metadata', 'metadata must be an object');
  for (const field of fields) {
    const table = `rollcall_index_${field}`;
    counts[table] = 0;
    if (!tables.has(table)) {
      if (normalized) add(table, 'missing entity table');
      continue;
    }
    const entries = [];
    const ordinals = new Set();
    for (const row of db
      .prepare(`SELECT entry_key, ordinal, value FROM ${table} ORDER BY ordinal`)
      .all()) {
      counts[table]++;
      if (!Number.isInteger(row.ordinal) || row.ordinal < 0 || ordinals.has(row.ordinal))
        add(`${table}:${row.entry_key}`, 'invalid or duplicate ordinal');
      ordinals.add(row.ordinal);
      try {
        const entry = JSON.parse(row.value);
        entries.push(entry);
        if (object(entry) && entry.id && String(entry.id) !== row.entry_key)
          add(`${table}:${row.entry_key}`, 'row key does not match entity id');
      } catch {
        add(`${table}:${row.entry_key}`, 'invalid JSON');
      }
    }
    if (!normalized && entries.length) add(table, 'entities exist without index metadata');
    if (snapshot) snapshot[field] = entries;
  }
  if (snapshot) for (const error of faceErrors(snapshot)) add('face-index', error);
  return {
    ok: issues.length === 0,
    integrityOk: integrity.every((row) => Object.values(row)[0] === 'ok'),
    counts,
    issues,
    warnings,
  };
}

function inspect(file) {
  const db = open(file);
  try {
    return db.transaction(() => inspectConnection(db))();
  } finally {
    db.close();
  }
}

// An exclusive output reservation prevents replacing any existing file.
function reserve(output) {
  const destination = path.resolve(output);
  const fd = fs.openSync(destination, 'wx', 0o600);
  fs.closeSync(fd);
  return destination;
}

function backup(source, output, requireHealthy = false) {
  const db = open(source);
  let destination;
  let stagingDir;
  try {
    const report = db.transaction(() => inspectConnection(db))();
    if (!report.integrityOk || (requireHealthy && !report.ok))
      throw new Error('Source database does not pass the required integrity/structure checks');
    destination = reserve(output);
    // Bun's SQLite requires VACUUM INTO to target a nonexistent file.
    // Keep the exclusive destination reservation and create the snapshot in
    // a private staging directory, then copy into our reserved file.
    stagingDir = fs.mkdtempSync(path.join(path.dirname(destination), '.rollcall-backup-'));
    const staging = path.join(stagingDir, 'snapshot.sqlite');
    db.prepare('VACUUM INTO ?').run(staging);
    fs.copyFileSync(staging, destination);
    fs.chmodSync(destination, 0o600);
    const candidate = inspect(destination);
    if (!candidate.integrityOk || (requireHealthy && !candidate.ok))
      throw new Error('Output database failed validation');
    return { output: destination, ...candidate };
  } catch (error) {
    if (destination) fs.unlinkSync(destination);
    throw error;
  } finally {
    db.close();
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function exportFaceIndex(source, output) {
  const db = open(source);
  let destination;
  try {
    const snapshot = db.transaction(() => {
      const report = inspectConnection(db);
      if (!report.ok) throw new Error('Database has active errors; repair them before exporting');
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((row) => row.name),
      );
      const meta =
        tables.has('rollcall_index_metadata') &&
        db.prepare('SELECT value FROM rollcall_index_metadata WHERE id=1').get();
      if (!meta) {
        const row = db
          .prepare("SELECT value FROM json_store WHERE namespace='face-index' AND key='default'")
          .get();
        if (!row) throw new Error('No face index to export');
        const value = JSON.parse(row.value);
        for (const field of fields) value[field] ??= [];
        return value;
      }
      const value = JSON.parse(meta.value);
      for (const field of fields)
        value[field] = db
          .prepare(`SELECT value FROM rollcall_index_${field} ORDER BY ordinal`)
          .all()
          .map((row) => JSON.parse(row.value));
      return value;
    })();
    destination = reserve(output);
    fs.writeFileSync(destination, JSON.stringify(snapshot), { mode: 0o600 });
    return { output: destination };
  } catch (error) {
    if (destination) fs.unlinkSync(destination);
    throw error;
  } finally {
    db.close();
  }
}

function repair(source, input, output, namespace, key = 'default') {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(input, 'utf8'));
  } catch {
    throw new Error('Cannot read replacement JSON; no database was changed');
  }
  const errors = namespaceErrors(namespace, value);
  if (namespace === 'face-index')
    for (const field of fields)
      if (!Array.isArray(value?.[field])) errors.push(`Replacement must include ${field}`);
  if (errors.length) throw new Error(`Replacement is invalid: ${errors.join('; ')}`);
  const candidate = backup(source, output);
  let db;
  try {
    db = open(candidate.output, false);
    db.transaction(() => {
      if (namespace === 'face-index' && key === 'default') {
        require('./faceIndexStore').createFaceIndexStore(db).write(value);
      } else
        db.prepare(
          'INSERT INTO json_store (namespace,key,value,updated_at) VALUES (?,?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at',
        ).run(namespace, key, JSON.stringify(value), Math.floor(Date.now() / 1000));
    })();
    db.close();
    db = null;
    const report = inspect(candidate.output);
    if (!report.ok)
      throw new Error('Candidate still has active errors; source database remains unchanged');
    return { output: candidate.output, ...report };
  } catch (error) {
    if (db) db.close();
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const file = candidate.output + suffix;
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    throw error;
  }
}

module.exports = { inspect, backup, exportFaceIndex, repair };
