#!/usr/bin/env bun
'use strict';

// One-time backfill for files that were already in the library when arrival
// tracking started (lib/mediaMeta.js's recordDiscoveredMedia() baseline).
// Those files have provenance.arrivedAt null, so the People page's "recently
// added" sort can only put them last. Their file modification time is the
// best remaining evidence of when they were downloaded, so it becomes an
// arrival time marked arrivalBasis 'estimated'. The files are also marked
// reviewed so they do not flood the New media inbox.
//
// Files that already have an arrival time are never touched, and files that
// are no longer on disk are skipped. Safe to rerun.
//
// Usage (same ROLLCALL_DATA_DIR/ROLLCALL_MEDIA_DIR as the server, e.g. inside
// the heimdal container):
//   bun scripts/backfill-arrival-times.js            # dry run: writes nothing
//   bun scripts/backfill-arrival-times.js --apply    # writes the estimates

const fs = require('fs');
const path = require('path');
const mediaMeta = require('../lib/mediaMeta');

const apply = process.argv.includes('--apply');
// Same source as server.js: the media directory must be set explicitly.
const mediaDir = process.env.ROLLCALL_MEDIA_DIR;
if (!mediaDir) {
  console.error('ROLLCALL_MEDIA_DIR must be set');
  process.exit(1);
}
const root = path.resolve(mediaDir) + path.sep;

const arrivals = {};
let missing = 0;
for (const [rel, meta] of Object.entries(mediaMeta.getAllMediaMeta())) {
  if (!meta?.provenance || meta.provenance.arrivedAt > 0) continue;
  const absPath = path.resolve(mediaDir, rel);
  if (!absPath.startsWith(root)) {
    missing++;
    continue;
  }
  try {
    arrivals[rel] = Math.floor(fs.statSync(absPath).mtimeMs / 1000);
  } catch {
    missing++;
  }
}

const times = Object.values(arrivals).sort((a, b) => a - b);
const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
console.log(`${times.length} file(s) would get an estimated arrival time`);
if (times.length) console.log(`File dates range ${day(times[0])} to ${day(times.at(-1))}`);
if (missing) console.log(`${missing} file(s) skipped: not on disk`);

if (!apply) {
  console.log('Dry run: nothing written. Rerun with --apply to write.');
} else {
  const updated = mediaMeta.backfillEstimatedArrivals(arrivals);
  console.log(`Updated ${updated} file(s)`);
}
