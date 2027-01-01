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
// Of a video under 50 seconds those 5 would be a large part, or all of it. The
// browser has the same share, SHORT_TAIL in web/src/lib/watch-position.js.
const SHORT_TAIL_SHARE = 0.1;

const isFinished = (position, duration) =>
  duration - position <=
  Math.min(
    MAX_TAIL,
    Math.max(Math.min(MIN_TAIL, duration * SHORT_TAIL_SHARE), duration * TAIL_SHARE),
  );

/**
 * Positions by the file's path in the media directory. `finished` says that the
 * video was watched to near its end at some time (RC-199), and stays when it is
 * started again. Where to go on follows from the position alone.
 */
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
  const read = db.prepare(
    'SELECT position_sec, duration_sec, finished FROM watch_positions WHERE rel = ?',
  );
  const readFinished = db.prepare('SELECT rel FROM watch_positions WHERE finished = 1');
  const write = db.prepare(`
    INSERT INTO watch_positions VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(rel) DO UPDATE SET position_sec = excluded.position_sec,
      duration_sec = excluded.duration_sec, finished = MAX(finished, excluded.finished),
      updated_at = excluded.updated_at
  `);
  const drop = db.prepare('DELETE FROM watch_positions WHERE rel = ?');
  return {
    /** Where to go on, or null to start from the beginning. */
    get(rel) {
      const row = read.get(rel);
      if (!row || row.position_sec < MIN_POSITION) return null;
      return isFinished(row.position_sec, row.duration_sec) ? null : row.position_sec;
    },
    /** Returns whether the video is finished at this position. */
    set(rel, position, duration) {
      const finished = isFinished(position, duration);
      if (!finished && position < MIN_POSITION && !read.get(rel)?.finished) drop.run(rel);
      else write.run(rel, position, duration, finished ? 1 : 0, Math.floor(Date.now() / 1000));
      return finished;
    },
    /** The paths of all videos that were ever finished. */
    watched: () => new Set(readFinished.all().map(({ rel }) => rel)),
    remove: db.transaction((rels) => {
      for (const rel of rels) drop.run(rel);
    }),
  };
}

module.exports = { createWatchPositionStore };
