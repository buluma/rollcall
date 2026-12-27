'use strict';

// Moment Albums (RC-76): hand-picked, ordered time ranges from videos, each
// with an optional title. Unlike saved collections (stored queries) and
// hashtag albums (derived), these are curated lists, so they get real tables:
// reordering and "which albums use this video" are queries, and deleting an
// album removes its entries through the foreign key.
//
// An entry keeps its media URL even after the file is gone; the routes mark
// it missing rather than dropping it, so a re-download brings it back.

const crypto = require('crypto');

/** @returns {string | null} why the range is invalid, or null when it is fine. */
function validateRange(start, end) {
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) {
    return 'start must be a number of seconds, 0 or more';
  }
  if (typeof end !== 'number' || !Number.isFinite(end)) return 'end must be a number of seconds';
  if (end <= start) return 'end must be after start';
  return null;
}

function createMomentAlbumStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS moment_albums (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS moment_entries (
      id TEXT PRIMARY KEY,
      album_id TEXT NOT NULL REFERENCES moment_albums(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      media_url TEXT NOT NULL,
      start_sec REAL NOT NULL,
      end_sec REAL NOT NULL,
      title TEXT,
      created_at INTEGER NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS moment_entries_album ON moment_entries (album_id, position)');
  db.exec('CREATE INDEX IF NOT EXISTS moment_entries_media ON moment_entries (media_url)');

  const now = () => Math.floor(Date.now() / 1000);
  const statements = {
    albums: db.prepare('SELECT * FROM moment_albums ORDER BY created_at, rowid'),
    album: db.prepare('SELECT * FROM moment_albums WHERE id = ?'),
    insertAlbum: db.prepare(
      'INSERT INTO moment_albums (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ),
    renameAlbum: db.prepare('UPDATE moment_albums SET name = ?, updated_at = ? WHERE id = ?'),
    touchAlbum: db.prepare('UPDATE moment_albums SET updated_at = ? WHERE id = ?'),
    deleteAlbum: db.prepare('DELETE FROM moment_albums WHERE id = ?'),
    entries: db.prepare(
      'SELECT * FROM moment_entries WHERE album_id = ? ORDER BY position, created_at, rowid',
    ),
    allEntries: db.prepare('SELECT * FROM moment_entries ORDER BY album_id, position, rowid'),
    entry: db.prepare('SELECT * FROM moment_entries WHERE album_id = ? AND id = ?'),
    nextPosition: db.prepare(
      'SELECT COALESCE(MAX(position), -1) + 1 AS next FROM moment_entries WHERE album_id = ?',
    ),
    insertEntry: db.prepare(
      'INSERT INTO moment_entries (id, album_id, position, media_url, start_sec, end_sec, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    updateEntry: db.prepare(
      'UPDATE moment_entries SET start_sec = ?, end_sec = ?, title = ? WHERE album_id = ? AND id = ?',
    ),
    deleteEntry: db.prepare('DELETE FROM moment_entries WHERE album_id = ? AND id = ?'),
    setPosition: db.prepare('UPDATE moment_entries SET position = ? WHERE album_id = ? AND id = ?'),
    mediaEntries: db.prepare('SELECT * FROM moment_entries WHERE media_url = ?'),
  };

  const toEntry = (row) => ({
    id: row.id,
    albumId: row.album_id,
    mediaUrl: row.media_url,
    start: row.start_sec,
    end: row.end_sec,
    title: row.title ?? null,
    createdAt: row.created_at,
  });
  const toAlbum = (row, entries) => ({
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    entries,
  });

  function getAlbum(id) {
    const row = statements.album.get(id);
    return row ? toAlbum(row, statements.entries.all(id).map(toEntry)) : null;
  }

  function listAlbums() {
    const byAlbum = new Map();
    for (const row of statements.allEntries.all()) {
      if (!byAlbum.has(row.album_id)) byAlbum.set(row.album_id, []);
      byAlbum.get(row.album_id).push(toEntry(row));
    }
    return statements.albums.all().map((row) => toAlbum(row, byAlbum.get(row.id) || []));
  }

  function createAlbum(name) {
    const id = crypto.randomUUID();
    const at = now();
    statements.insertAlbum.run(id, name, at, at);
    return getAlbum(id);
  }

  function renameAlbum(id, name) {
    if (!statements.renameAlbum.run(name, now(), id).changes) return null;
    return getAlbum(id);
  }

  function deleteAlbum(id) {
    return statements.deleteAlbum.run(id).changes > 0;
  }

  // Transactions that read before writing are immediate, here and below: SQLite
  // skips the busy timeout when a transaction that began as a read asks to write.
  const addEntry = db.transaction((albumId, { mediaUrl, start, end, title = null }) => {
    if (!statements.album.get(albumId)) return null;
    const problem = validateRange(start, end);
    if (problem) throw new Error(problem);
    const id = crypto.randomUUID();
    const { next } = statements.nextPosition.get(albumId);
    statements.insertEntry.run(id, albumId, next, mediaUrl, start, end, title, now());
    statements.touchAlbum.run(now(), albumId);
    return toEntry(statements.entry.get(albumId, id));
  }).immediate;

  const updateEntry = db.transaction((albumId, entryId, changes) => {
    const row = statements.entry.get(albumId, entryId);
    if (!row) return null;
    const start = changes.start ?? row.start_sec;
    const end = changes.end ?? row.end_sec;
    const title = changes.title === undefined ? row.title : changes.title;
    const problem = validateRange(start, end);
    if (problem) throw new Error(problem);
    statements.updateEntry.run(start, end, title, albumId, entryId);
    statements.touchAlbum.run(now(), albumId);
    return toEntry(statements.entry.get(albumId, entryId));
  }).immediate;

  const removeEntry = db.transaction((albumId, entryId) => {
    const removed = statements.deleteEntry.run(albumId, entryId).changes > 0;
    if (removed) statements.touchAlbum.run(now(), albumId);
    return removed;
  });

  // `entryIds` must name every entry of the album exactly once.
  const reorderEntries = db.transaction((albumId, entryIds) => {
    if (!statements.album.get(albumId)) return false;
    const current = statements.entries.all(albumId).map((row) => row.id);
    const wanted = new Set(entryIds);
    if (
      wanted.size !== entryIds.length ||
      entryIds.length !== current.length ||
      current.some((id) => !wanted.has(id))
    ) {
      throw new Error('order must list every entry once');
    }
    entryIds.forEach((id, position) => statements.setPosition.run(position, albumId, id));
    statements.touchAlbum.run(now(), albumId);
    return true;
  }).immediate;

  function entriesForMedia(mediaUrl) {
    return statements.mediaEntries.all(mediaUrl).map(toEntry);
  }

  return {
    listAlbums,
    getAlbum,
    createAlbum,
    renameAlbum,
    deleteAlbum,
    addEntry,
    updateEntry,
    removeEntry,
    reorderEntries,
    entriesForMedia,
  };
}

module.exports = { createMomentAlbumStore, validateRange };
