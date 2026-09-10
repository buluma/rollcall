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
//   node scripts/resplit-persons.js            # dry run: reports only
//   node scripts/resplit-persons.js --apply    # writes the result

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
        console.log('\nDry run only — nothing written. Re-run with --apply to write this.');
        return;
    }

    saveIndex(working);
    console.log('\nWritten.');
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
