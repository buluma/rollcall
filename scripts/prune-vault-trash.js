#!/usr/bin/env node
'use strict';

// Permanent cleanup is intentionally opt-in. Run a dry run first:
//   node scripts/prune-vault-trash.js --older-than-days 30
// Then apply the reviewed result:
//   node scripts/prune-vault-trash.js --older-than-days 30 --apply

const vaultStore = require('../lib/vaultStore');

function usage(message) {
  if (message) console.error(`Error: ${message}\n`);
  console.error(
    'Usage: node scripts/prune-vault-trash.js --older-than-days <positive integer> [--apply]',
  );
  process.exitCode = 2;
}

const daysIndex = process.argv.indexOf('--older-than-days');
if (daysIndex === -1 || !process.argv[daysIndex + 1]) usage('missing --older-than-days');
const days = Number(process.argv[daysIndex + 1]);
if (!Number.isInteger(days) || days < 1) usage('--older-than-days must be a positive integer');

if (process.exitCode) process.exit();

const apply = process.argv.includes('--apply');
const cutoffSeconds = Math.floor(Date.now() / 1000) - days * 24 * 60 * 60;
const result = vaultStore.pruneDeleted({ cutoffSeconds, apply });
const unavailable = result.candidates.filter((candidate) => !candidate.available);

console.log(
  `${apply ? 'Applied' : 'Dry run'}: ${result.candidates.length} deleted item(s) older than ${days} day(s).`,
);
if (result.removed.length) console.log(`Removed ${result.removed.length} recovery copy/copies.`);
if (unavailable.length) {
  console.log(
    `Skipped ${unavailable.length} item(s) because the recovery copy is missing; metadata was retained.`,
  );
}
if (!apply)
  console.log(
    'No files or metadata were changed. Re-run with --apply to permanently remove eligible items.',
  );
