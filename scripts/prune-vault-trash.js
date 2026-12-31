#!/usr/bin/env node
'use strict';

// Permanent cleanup is intentionally opt-in. Run a dry run first:
//   node scripts/prune-vault-trash.js
// Then apply the reviewed result:
//   node scripts/prune-vault-trash.js --apply
// Files are kept for ROLLCALL_VAULT_TRASH_DAYS (7), which is also what the
// Vault trash page promises. Files that Rollcall moved there by itself can have
// a shorter keep time of their own. --older-than-days overrides both for one run.
// Rollcall can also do this by itself: see ROLLCALL_VAULT_TRASH_CLEANUP.
// With ROLLCALL_VAULT_TRASH_PHOTOS set, videos stay until Rollcall has saved
// their photos. Recordings that need a copy in Telegram stay until it was sent.

const config = require('../lib/config');
const vaultStore = require('../lib/vaultStore');

function usage(message) {
  if (message) console.error(`Error: ${message}\n`);
  console.error(
    'Usage: node scripts/prune-vault-trash.js [--older-than-days <positive integer>] [--apply]',
  );
  process.exitCode = 2;
}

const daysIndex = process.argv.indexOf('--older-than-days');
const days = daysIndex === -1 ? config.VAULT_TRASH_DAYS : Number(process.argv[daysIndex + 1]);
if (!Number.isInteger(days) || days < 1) usage('--older-than-days must be a positive integer');

if (process.exitCode) process.exit();

const apply = process.argv.includes('--apply');
const now = Math.floor(Date.now() / 1000);
const cutoffSeconds = now - days * 24 * 60 * 60;
const at = daysIndex === -1 ? now : undefined;
const result = vaultStore.pruneDeleted({ cutoffSeconds, at, apply });
const early = at && result.candidates.filter(({ hasOwnKeepTime }) => hasOwnKeepTime).length;
const unavailable = result.candidates.filter((candidate) => !candidate.available);
const waiting = result.candidates.filter((candidate) => candidate.available && candidate.waiting);
const withoutCopy = waiting.filter((candidate) => candidate.waitingForCopy).length;

console.log(
  `${apply ? 'Applied' : 'Dry run'}: ${result.candidates.length} deleted item(s) older than ${days} day(s).`,
);
if (early)
  console.log(
    `Of them, ${early} ${early === 1 ? 'was' : 'were'} moved there by Rollcall to free space, which it keeps for less time.`,
  );
if (result.removed.length) console.log(`Removed ${result.removed.length} recovery copy/copies.`);
if (unavailable.length) {
  console.log(
    `Skipped ${unavailable.length} item(s) because the recovery copy is missing; metadata was retained.`,
  );
}
if (waiting.length > withoutCopy)
  console.log(
    `Kept ${waiting.length - withoutCopy} video(s) because their photos are not saved yet.`,
  );
if (withoutCopy)
  console.log(`Kept ${withoutCopy} recording(s) because Telegram has no copy of them yet.`);
if (result.failed.length) {
  // Without file names, as this output may end up in a log.
  const codes = new Set(result.failed.map(({ error }) => error.code || error.name));
  console.error(
    `Could not delete ${result.failed.length} item(s) (${[...codes].join(', ')}); they were kept.`,
  );
  process.exitCode = 1;
}
if (!apply)
  console.log(
    'No files or metadata were changed. Re-run with --apply to permanently remove eligible items.',
  );
