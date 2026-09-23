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
const deleteNamespace = db.prepare('DELETE FROM json_store WHERE namespace = ?');

function get(namespace, key = 'default') {
  const row = readStatement.get(namespace, key);
  if (!row) return undefined;
  try {
    return JSON.parse(row.value);
  } catch {
    return undefined;
  }
}

function set(namespace, value, key = 'default') {
  write(namespace, key, value);
}

function remove(namespace, key = null) {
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
  } catch {
    return fallback;
  }

  set(namespace, value);
  const backup = `${file}.migrated`;
  if (!fs.existsSync(backup)) fs.renameSync(file, backup);
  else fs.rmSync(file, { force: true });
  return value;
}

function close() {
  if (db.open) db.close();
}

module.exports = { DATA_DIR, DB_FILE, get, read: get, set, remove, importJson, close };
