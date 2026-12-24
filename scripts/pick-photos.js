#!/usr/bin/env bun
'use strict';

// Tries the photo set picker on one video, outside the library:
//   ROLLCALL_SIDECAR_URL=http://host:8011 bun scripts/pick-photos.js <video> <output folder> [--count 20]
// It reads the video and writes only to the output folder.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs } = require('util');

function usage(message) {
  console.error(
    `Error: ${message}\n\nUsage: bun scripts/pick-photos.js <video> <output folder> [--count <positive integer>]`,
  );
  process.exit(2);
}

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { count: { type: 'string' } } });
} catch (err) {
  usage(err.message);
}
const [video, outDir] = args.positionals;
if (!video || !outDir || args.positionals.length > 2)
  usage('expected a video and an output folder');
const count = args.values.count === undefined ? undefined : Number(args.values.count);
if (count !== undefined && (!Number.isInteger(count) || count < 1))
  usage('--count must be a positive integer');

// Loading the shared modules opens the library's SQLite store. A trial run has
// no business touching the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-photos-data-'));
process.env.ROLLCALL_DATA_DIR = dataDir;
process.on('exit', () => fs.rmSync(dataDir, { recursive: true, force: true }));

const { pickPhotos } = require('../lib/photoSetPicker');

const started = Date.now();
pickPhotos(path.resolve(video), path.resolve(outDir), { count })
  .then((result) => {
    for (const photo of result.photos)
      console.log(
        `${path.basename(photo.path)}  look ${photo.look}  score ${photo.score.toFixed(2)}${photo.hasFace ? '' : '  no face'}`,
      );
    console.log(
      `${result.photos.length} photos from ${result.candidates} moments (${result.withPerson} with a person, ${result.looks} looks) in ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
  })
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
