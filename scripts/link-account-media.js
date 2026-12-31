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
// --downloads also looks at TikTok downloads, and then only adds files that are
// on nobody. It leaves out accounts without a person that have files on someone:
// those were often renamed, and adding them would make the same person twice.
//
// Usage (same ROLLCALL_DATA_DIR/ROLLCALL_MEDIA_DIR as the server, while no scan
// is running):
//   bun scripts/link-account-media.js            # dry run: writes nothing
//   bun scripts/link-account-media.js --apply    # adds the files
//   bun scripts/link-account-media.js --downloads [--apply]

const { getPersons, linkAccountMedia } = require('../lib/faceIndexer');
const mediaMeta = require('../lib/mediaMeta');
const vaultStore = require('../lib/vaultStore');

const apply = process.argv.includes('--apply');
const downloads = process.argv.includes('--downloads');
if (!process.env.ROLLCALL_MEDIA_DIR) {
  console.error('ROLLCALL_MEDIA_DIR must be set');
  process.exit(1);
}

const byHandle = new Map();
for (const [rel, meta] of Object.entries(mediaMeta.getAllMediaMeta())) {
  if (!meta?.authorHandle) continue;
  if (!downloads && !['photo-set', 'upload'].includes(meta.provenance?.method)) continue;
  if (!byHandle.has(meta.authorHandle)) byHandle.set(meta.authorHandle, []);
  byHandle.get(meta.authorHandle).push(vaultStore.urlFromRel(rel));
}

const people = getPersons();
const names = new Map(people.map(({ id, name }) => [id, name]));
const onSomeone = new Set(
  downloads ? people.flatMap(({ mediaUrls }) => mediaUrls.map(vaultStore.relFromUrl)) : [],
);
let files = 0;
let persons = 0;
let created = 0;
let leftOut = 0;
for (const [handle, urls] of [...byHandle].sort(([a], [b]) => a.localeCompare(b))) {
  const loose = urls.filter((url) => !onSomeone.has(vaultStore.relFromUrl(url)));
  if (!loose.length) continue;
  const plan = linkAccountMedia(handle, loose, { dryRun: true });
  if (plan.ok && plan.created && loose.length < urls.length) {
    leftOut += plan.linked.length;
    console.log(
      `${handle}: ${plan.linked.length} file(s) left out, its other files are on someone`,
    );
    continue;
  }
  const result = apply && plan.ok ? linkAccountMedia(handle, loose) : plan;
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
if (leftOut)
  console.log(`Left out ${leftOut} file(s) of accounts whose other files are on someone`);
if (!apply) console.log('Dry run: nothing written. Rerun with --apply to write.');
