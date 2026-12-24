#!/usr/bin/env bun
'use strict';

// Puts photos and videos an app sent for a known account on that account's
// person, for files that arrived before lib/faceRoutes.js did this after every
// scan. Without it, such files appear on a profile only if a face was found.
//
// Only photo sets and uploads are looked at, not TikTok downloads. Files that
// are no longer on disk are skipped. A file someone removed from its account's
// person is added again, so this is meant to run once.
//
// Usage (same ROLLCALL_DATA_DIR/ROLLCALL_MEDIA_DIR as the server, while no scan
// is running):
//   bun scripts/link-account-media.js            # dry run: writes nothing
//   bun scripts/link-account-media.js --apply    # adds the files

const { getPersons, linkAccountMedia } = require('../lib/faceIndexer');
const mediaMeta = require('../lib/mediaMeta');
const vaultStore = require('../lib/vaultStore');

const apply = process.argv.includes('--apply');
if (!process.env.ROLLCALL_MEDIA_DIR) {
  console.error('ROLLCALL_MEDIA_DIR must be set');
  process.exit(1);
}

const byHandle = new Map();
for (const [rel, meta] of Object.entries(mediaMeta.getAllMediaMeta())) {
  if (!meta?.authorHandle || !['photo-set', 'upload'].includes(meta.provenance?.method)) continue;
  if (!byHandle.has(meta.authorHandle)) byHandle.set(meta.authorHandle, []);
  byHandle.get(meta.authorHandle).push(vaultStore.urlFromRel(rel));
}

const names = new Map(getPersons().map(({ id, name }) => [id, name]));
let files = 0;
let persons = 0;
let created = 0;
for (const [handle, urls] of [...byHandle].sort(([a], [b]) => a.localeCompare(b))) {
  const result = linkAccountMedia(handle, urls, { dryRun: !apply });
  if (!result.ok) {
    console.error(result.error);
    process.exit(1);
  }
  if (!result.linked.length) continue;
  files += result.linked.length;
  persons++;
  if (result.created) created++;
  const target = result.created ? 'new person' : `joins ${names.get(result.personId)}`;
  console.log(`${handle}: ${result.linked.length} file(s), ${target}`);
}

const summary = `${files} file(s) to ${persons} person(s), ${created} of them new`;
console.log(apply ? `Added ${summary}` : `Would add ${summary}`);
if (!apply) console.log('Dry run: nothing written. Rerun with --apply to write.');
