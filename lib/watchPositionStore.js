'use strict';

// How far each video was watched (RC-197), so that the viewer can go on from
// there. A table of its own: the positions change every few seconds while
// someone watches, and what is kept in memory about the library does not depend
// on them (see changeToken() in lib/sqliteStore.js).

// Before this the video has hardly begun, and is not worth going on from.
const MIN_POSITION = 10;
// The last part counts as finished, as few people watch a video to its last second.
const TAIL_SHARE = 0.05;
const MIN_TAIL = 5;
const MAX_TAIL = 30;

const isFinished = (position, duration) =>
  duration - position <= Math.min(MAX_TAIL, Math.max(MIN_TAIL, duration * TAIL_SHARE));

/** Positions by the file's path in the media directory. */
function createWatchPositionStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS watch_positions (
      rel TEXT PRIMARY KEY,
      position_sec REAL NOT NULL,
      duration_sec REAL NOT NULL,
      finished INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  const read = db.prepare('SELECT position_sec, finished FROM watch_positions WHERE rel = ?');
  const write = db.prepare(`
    INSERT INTO watch_positions VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(rel) DO UPDATE SET position_sec = excluded.position_sec,
      duration_sec = excluded.duration_sec, finished = excluded.finished, updated_at = excluded.updated_at
  `);
  const drop = db.prepare('DELETE FROM watch_positions WHERE rel = ?');
  return {
    /** Where to go on, or null to start from the beginning. */
    get(rel) {
      const row = read.get(rel);
      return row && !row.finished ? row.position_sec : null;
    },
    set(rel, position, duration) {
      const finished = isFinished(position, duration);
      if (!finished && position < MIN_POSITION) drop.run(rel);
      else write.run(rel, position, duration, finished ? 1 : 0, Math.floor(Date.now() / 1000));
    },
    remove: db.transaction((rels) => {
      for (const rel of rels) drop.run(rel);
    }),
  };
}

module.exports = { createWatchPositionStore };
