'use strict';

// Albums of files that someone picked (RC-196). Saved collections are stored
// filters, hashtag albums are derived and moment albums hold time ranges of
// videos, so none of them can hold such a list.
//
// A file is kept by its path in the media directory, so it is in an album only
// once however its URL was written, and a move in or out of the Vault changes
// nothing here. The path stays when its file is gone, and the routes pass over
// it: a Vault file can come back from the trash, and a post can be downloaded
// again. Rollcall gives files names with an id of their own, so the place is not
// taken by another file.

const crypto = require('crypto');

function createFileAlbumStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_albums (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_album_files (
      album_id TEXT NOT NULL REFERENCES file_albums(id) ON DELETE CASCADE,
      rel TEXT NOT NULL,
      PRIMARY KEY (album_id, rel)
    )
  `);

  const statements = {
    list: db.prepare('SELECT id, name FROM file_albums ORDER BY created_at, rowid'),
    get: db.prepare('SELECT id, name FROM file_albums WHERE id = ?'),
    create: db.prepare('INSERT INTO file_albums (id, name, created_at) VALUES (?, ?, ?)'),
    rename: db.prepare('UPDATE file_albums SET name = ? WHERE id = ?'),
    remove: db.prepare('DELETE FROM file_albums WHERE id = ?'),
    files: db.prepare('SELECT rel FROM file_album_files WHERE album_id = ?'),
    addFile: db.prepare('INSERT OR IGNORE INTO file_album_files (album_id, rel) VALUES (?, ?)'),
    removeFile: db.prepare('DELETE FROM file_album_files WHERE album_id = ? AND rel = ?'),
  };

  const get = (id) => statements.get.get(id) || null;

  // Runs one statement for each file, in one write. Returns how many changed
  // something, or null without such an album. It is immediate because SQLite
  // does not wait for a lock when a transaction that began as a read writes.
  const forEachFile = (statement) =>
    db.transaction((id, rels) => {
      if (!get(id)) return null;
      let changed = 0;
      for (const rel of rels) changed += statement.run(id, rel).changes;
      return changed;
    }).immediate;

  return {
    list: () => statements.list.all(),
    get,
    create(name) {
      const id = crypto.randomUUID();
      statements.create.run(id, name, Math.floor(Date.now() / 1000));
      return get(id);
    },
    rename: (id, name) => (statements.rename.run(name, id).changes ? get(id) : null),
    remove: (id) => statements.remove.run(id).changes > 0,
    /** The paths of the files in an album, or null without such an album. */
    files: (id) => (get(id) ? new Set(statements.files.all(id).map(({ rel }) => rel)) : null),
    addFiles: forEachFile(statements.addFile),
    removeFiles: forEachFile(statements.removeFile),
  };
}

module.exports = { createFileAlbumStore };
