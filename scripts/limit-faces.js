#!/usr/bin/env bun
'use strict';

// Applies the limit on faces per person to an index that grew without one
// (RC-202). Afterwards every scan keeps to ROLLCALL_MAX_FACES_PER_PERSON by
// itself. What goes: face records and their crops. What stays: every file, who
// it belongs to, covers, and the "Has faces" filter.
//
// The server can keep running. Everyone is done on their own, so it can be
// stopped at any time and run again. Back up the database first: faces that are
// gone come back only by scanning their files again.
//
// Usage (same ROLLCALL_DATA_DIR/ROLLCALL_MEDIA_DIR as the server):
//   bun scripts/limit-faces.js [--limit 100]           # dry run: writes nothing
//   bun scripts/limit-faces.js [--limit 100] --apply

const { parseArgs } = require('node:util');
const config = require('../lib/config');
const { getPersons, limitPersonFaces } = require('../lib/faceIndexer');

// So that requests of the running server get a turn in between.
const PAUSE_MS = 250;

async function main(args) {
  const { values } = parseArgs({
    args,
    options: { apply: { type: 'boolean' }, limit: { type: 'string' } },
  });
  if (!process.env.ROLLCALL_MEDIA_DIR) throw new Error('ROLLCALL_MEDIA_DIR must be set');
  const limit = Number(values.limit ?? config.MAX_FACES_PER_PERSON);
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error('Give a --limit of 1 or more, or set ROLLCALL_MAX_FACES_PER_PERSON');

  const totals = { people: 0, before: 0, dropped: 0, emptied: 0, failed: 0 };
  for (const { id, count } of getPersons()) {
    if (count <= limit) continue;
    try {
      const result = limitPersonFaces(id, limit, { dryRun: !values.apply });
      if (!result?.dropped) continue;
      totals.people++;
      totals.before += result.faces;
      totals.dropped += result.dropped;
      totals.emptied += result.emptied;
      console.log(
        `${result.name}: ${result.faces} faces, ${result.dropped} go, ${result.emptied} file(s) keep no face`,
      );
    } catch (error) {
      totals.failed++;
      console.error(`${id}: ${error.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, values.apply ? PAUSE_MS : 0));
  }
  const summary = `${totals.dropped} of ${totals.before} faces of ${totals.people} people; ${totals.emptied} files keep their person but no face`;
  console.log(values.apply ? `Removed ${summary}` : `Would remove ${summary}`);
  if (!values.apply) console.log('Dry run: nothing written. Rerun with --apply to write.');
  if (totals.failed) throw new Error(`${totals.failed} people could not be done. Run this again.`);
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
