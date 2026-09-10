'use strict';

// Integration test for scripts/resplit-persons.js — spawns the real script
// as a child process (same as an operator running it by hand) against a
// temp data dir and a minimal fake sidecar HTTP server, rather than mocking
// faceSidecarClient the way the unit tests do: this script's whole point is
// the CLI wiring (dry-run vs --apply, what actually gets written), which a
// require()-and-mock approach wouldn't exercise the same way.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'resplit-persons.js');

function embedding(fill) {
    return new Array(512).fill(fill);
}

describe('scripts/resplit-persons.js', () => {
    let mediaDir;
    let dataDir;
    let server;
    let sidecarUrl;

    beforeEach(async () => {
        mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-resplit-media-'));
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-resplit-data-'));
        fs.writeFileSync(path.join(mediaDir, 'x.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaDir, 'y.jpg'), 'bytes');

        // A contaminated person spanning two handles — exactly what this
        // migration exists to split. No handle-less faces here, so the
        // fake sidecar's /cluster response only needs to satisfy coverage
        // (every input idx present), not actually group anything.
        fs.writeFileSync(
            path.join(dataDir, 'rollcall-index.json'),
            JSON.stringify({
                version: 2,
                model: 'buffalo_l',
                dim: 512,
                persons: [
                    {
                        id: 'person_jumbled',
                        name: '@x',
                        nameSource: 'default',
                        mediaUrls: ['/media-files/x.jpg', '/media-files/y.jpg'],
                        centroid: embedding(0.5),
                        faceCount: 2,
                        sourceHandles: ['@x', '@y'],
                    },
                ],
                faces: [
                    {
                        id: 'face_x',
                        mediaUrl: '/media-files/x.jpg',
                        embedding: embedding(0.1),
                        sourceHandle: '@x',
                        personId: 'person_jumbled',
                        pinnedPersonId: null,
                    },
                    {
                        id: 'face_y',
                        mediaUrl: '/media-files/y.jpg',
                        embedding: embedding(0.9),
                        sourceHandle: '@y',
                        personId: 'person_jumbled',
                        pinnedPersonId: null,
                    },
                ],
                indexed: [],
                indexedUrls: [],
            }),
        );

        server = http.createServer((req, res) => {
            if (req.method === 'GET' && req.url === '/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            if (req.method === 'POST' && req.url === '/cluster') {
                let raw = '';
                req.on('data', (chunk) => { raw += chunk; });
                req.on('end', () => {
                    const { faces } = JSON.parse(raw);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    // Every face its own noise point — sufficient coverage,
                    // no grouping needed for this test's assertions.
                    res.end(
                        JSON.stringify({ clusters: [], noise: faces.map((_, i) => i) }),
                    );
                });
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        sidecarUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(mediaDir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Async, not execFileSync — a sync spawn blocks this process's event
    // loop, which is exactly what the fake sidecar `server` above (running
    // in this same process) needs free to accept and answer the child's
    // request. A sync spawn here just deadlocks until the child's own
    // fetch() times out.
    async function run(args) {
        const { stdout } = await execFileAsync('node', [SCRIPT_PATH, ...args], {
            env: {
                ...process.env,
                ROLLCALL_DATA_DIR: dataDir,
                ROLLCALL_MEDIA_DIR: mediaDir,
                ROLLCALL_SIDECAR_URL: sidecarUrl,
            },
            encoding: 'utf8',
        });
        return stdout;
    }

    function readIndex() {
        return JSON.parse(fs.readFileSync(path.join(dataDir, 'rollcall-index.json'), 'utf8'));
    }

    test('dry run reports the split but writes nothing', async () => {
        const output = await run([]);

        expect(output).toContain('1 person(s) currently span more than one handle');
        expect(output).toContain('@x, @y');
        expect(output).toContain('2 new person(s) created by the split');
        expect(output).toContain('Dry run only');

        // Untouched on disk.
        const index = readIndex();
        expect(index.persons).toHaveLength(1);
        expect(index.persons[0].id).toBe('person_jumbled');
    });

    test('--apply writes the split: two handle-keyed persons replace the jumbled one', async () => {
        const output = await run(['--apply']);

        expect(output).toContain('Written.');

        const index = readIndex();
        expect(index.persons).toHaveLength(2);
        const byHandle = (h) => index.persons.find((p) => p.identityHandle === h);

        const x = byHandle('@x');
        const y = byHandle('@y');
        expect(x).toBeTruthy();
        expect(y).toBeTruthy();
        expect(x.name).toBe('@x');
        expect(y.name).toBe('@y');
        expect(x.mediaUrls).toEqual(['/media-files/x.jpg']);
        expect(y.mediaUrls).toEqual(['/media-files/y.jpg']);

        // The old jumbled person's id doesn't survive — see the "no
        // plausible way to guess which split should inherit it" comment
        // in the script itself.
        expect(index.persons.some((p) => p.id === 'person_jumbled')).toBe(false);
    });

    test('backfills sourceHandle from mediaMeta so pre-#70 face records actually consolidate into their handle', async () => {
        // Regression for the real bug found running this live on 2026-09-10:
        // a face detected before #70 shipped permanently has no
        // sourceHandle, even though its file's media-meta.json entry has
        // always had the correct authorHandle. Without backfilling it
        // first, that face just re-matches its OLD person by plain
        // embedding distance (same centroid, same id, same default name) —
        // the migration silently does nothing for it instead of routing it
        // to the correct handle-keyed person.
        fs.writeFileSync(path.join(mediaDir, 'z.jpg'), 'bytes');
        fs.writeFileSync(
            path.join(dataDir, 'media-meta.json'),
            JSON.stringify({ 'z.jpg': { authorHandle: '@zed' } }),
        );
        fs.writeFileSync(
            path.join(dataDir, 'rollcall-index.json'),
            JSON.stringify({
                version: 2,
                model: 'buffalo_l',
                dim: 512,
                persons: [
                    {
                        id: 'person_ghost',
                        name: 'Person 1',
                        nameSource: 'default',
                        mediaUrls: ['/media-files/z.jpg'],
                        centroid: embedding(0.5),
                        faceCount: 1,
                        identityHandle: null,
                        sourceHandles: [],
                    },
                ],
                faces: [
                    {
                        id: 'face_ghost',
                        mediaUrl: '/media-files/z.jpg',
                        embedding: embedding(0.5),
                        // No sourceHandle at all — exactly what a pre-#70
                        // detection left behind.
                        personId: 'person_ghost',
                        pinnedPersonId: null,
                    },
                ],
                indexed: [],
                indexedUrls: [],
            }),
        );

        await run(['--apply']);

        const index = readIndex();
        const ghost = index.persons.find((p) => p.id === 'person_ghost');
        const zed = index.persons.find((p) => p.identityHandle === '@zed');

        // The bug: without the backfill, `ghost` survives unchanged (same
        // id, still named "Person 1") and `zed` never exists at all.
        expect(ghost).toBeUndefined();
        expect(zed).toBeTruthy();
        expect(zed.name).toBe('@zed');
        expect(zed.mediaUrls).toEqual(['/media-files/z.jpg']);
    });

    test('refuses to run against a stale/version-mismatched index instead of writing an empty one over it', async () => {
        // loadIndex() returns an *empty* index for a version/model/dim
        // mismatch (see lib/faceIndexer.js) — without the guard,
        // rebuildPersons() would see zero faces, set persons to [], and
        // --apply would silently destroy the real (just old-format) index.
        fs.writeFileSync(
            path.join(dataDir, 'rollcall-index.json'),
            JSON.stringify({
                version: 1, // real INDEX_VERSION is 2 — deliberate mismatch
                persons: [{ id: 'legacy_person', name: 'Legacy', mediaUrls: [] }],
                faces: [],
            }),
        );

        await expect(run([])).rejects.toThrow();
        await expect(run(['--apply'])).rejects.toThrow();

        // Untouched either way — still the original stale file, not an
        // empty one.
        const raw = fs.readFileSync(path.join(dataDir, 'rollcall-index.json'), 'utf8');
        expect(JSON.parse(raw).persons).toEqual([
            { id: 'legacy_person', name: 'Legacy', mediaUrls: [] },
        ]);
    });
});
