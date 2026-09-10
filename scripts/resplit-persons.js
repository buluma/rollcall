#!/usr/bin/env node
'use strict';

// One-time migration for the handle-first-identity work (lib/faceIndexer.js's
// rebuildPersons() handle boundary, PRs #70/#72) — that fix only applies
// going forward: buildIndex() only reruns rebuildPersons() when a scan
// actually detected/processed something new (its own detectedAny/
// startingOver gate), so a person who was already jumbled across multiple
// TikTok handles *before* the fix shipped stays jumbled forever without
// this. It forces rebuildPersons() to re-derive every person from the
// CURRENT index alone — no new face detection, just re-grouping faces that
// are already there.
//
// Usage (run wherever ROLLCALL_DATA_DIR/ROLLCALL_SIDECAR_URL point at the
// real data — e.g. inside the heimdal container, same env this package's
// server normally runs with):
//   node scripts/resplit-persons.js            # dry run: leaves rollcall-index.json
//                                               # untouched, but does still
//                                               # rewrite cover-crop images
//                                               # (see the dry-run log line)
//   node scripts/resplit-persons.js --apply    # writes the index too

const faceIndexer = require('../lib/faceIndexer');
const faceSidecar = require('../lib/faceSidecarClient');
const { loadIndex, saveIndex, rebuildPersons } = faceIndexer._private;

function describePerson(p) {
    const handles = (p.sourceHandles || []).join(', ') || '(handle-less)';
    return `${p.name} (${p.id}): ${handles} [${p.faceCount || 0} faces]`;
}

async function main() {
    const apply = process.argv.includes('--apply');

    const health = await faceSidecar.health();
    if (!health.ok) {
        console.error(`Sidecar unreachable (${health.error || 'unknown error'}) — this needs a live tgdl-faces sidecar to recluster handle-less faces, same as a normal scan.`);
        process.exitCode = 1;
        return;
    }

    const before = loadIndex();
    // loadIndex() returns an *empty* index (persons/faces/indexed all
    // wiped, legacyPersons carried separately and never persisted by
    // saveIndex()) when the on-disk file's version/model/dim doesn't match
    // this build — a genuinely stale/incompatible index, not "nothing to
    // split". Without this guard, rebuildPersons() would see zero faces,
    // set persons to [], and --apply would happily write that empty result
    // over the real file — destroying it, not migrating it. A normal scan
    // (buildIndex) is what actually handles that case (it re-detects
    // everything from scratch); this script only ever re-groups faces that
    // are already there.
    if (before.needsRebuild) {
        console.error(
            'On-disk index is from an older version/model/dim — loadIndex() returned an empty index, so there is nothing to re-split. Run a normal scan first (POST /index-faces, or buildIndex()); --apply here would overwrite the real index with an empty one.',
        );
        process.exitCode = 1;
        return;
    }

    const beforePersons = before.persons || [];
    const beforeIds = new Set(beforePersons.map((p) => p.id));

    const contaminated = beforePersons.filter((p) => (p.sourceHandles || []).length > 1);
    console.log(`Loaded ${beforePersons.length} persons, ${before.faces?.length || 0} faces.`);
    console.log(`${contaminated.length} person(s) currently span more than one handle:`);
    for (const p of contaminated) console.log(`  - ${describePerson(p)}`);

    // A shallow copy so rebuildPersons() (which mutates `.persons` and each
    // face's `.personId` in place) never touches what loadIndex() itself
    // cached/returned — `before` stays the pristine pre-migration snapshot
    // for the diff below, dry run or not.
    const working = { ...before, persons: [...beforePersons] };
    console.log('\nReclustering (this hits the sidecar, same cost as a normal rescan)...');
    const result = await rebuildPersons(working, before);
    if (!result.ok) {
        console.error(`rebuildPersons failed: ${result.error}`);
        process.exitCode = 1;
        return;
    }

    const afterPersons = working.persons || [];
    const newPersons = afterPersons.filter((p) => !beforeIds.has(p.id));
    const afterIds = new Set(afterPersons.map((p) => p.id));
    const removedPersons = beforePersons.filter((p) => !afterIds.has(p.id));

    console.log(`\nAfter re-split: ${afterPersons.length} persons (was ${beforePersons.length}).`);
    console.log(`${newPersons.length} new person(s) created by the split:`);
    for (const p of newPersons) console.log(`  + ${describePerson(p)}`);
    if (removedPersons.length) {
        // Expected for a contaminated person with no handle-less remnant
        // left to match against (see rebuildPersons's oldPersonsForClustering
        // filter) — their identity/custom name doesn't carry over to any one
        // of the new handle-keyed persons that replace them, by design: no
        // plausible way to guess which split should inherit it.
        console.log(`${removedPersons.length} old person(s) had no remaining match and were replaced:`);
        for (const p of removedPersons) console.log(`  - ${describePerson(p)}`);
    }

    if (!apply) {
        // "Nothing written" is about rollcall-index.json specifically, not
        // literally every file: rebuildPersons() (already run above, by
        // design — the report needs its real output) calls copyBestCrop()
        // for every person it builds, which does copy cover-crop JPGs into
        // FACES_DIR regardless of --apply. A dry run is safe to run
        // repeatedly for the *identity* decision this reports on, but it
        // can still rewrite/orphan crop files on disk.
        console.log(
            '\nDry run only — rollcall-index.json is unchanged (crop images in .rollcall/ may have been rewritten by the reclustering above, independent of --apply). Re-run with --apply to write the index.',
        );
        return;
    }

    saveIndex(working);
    console.log('\nWritten.');
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
