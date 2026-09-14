'use strict';

const vm = require('vm');
const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function personFile(name) {
    return { url: `/media-files/${name}.jpg`, type: 'image', similarity: 100, matchType: 'exact' };
}

function buildApp(responses = {}) {
    const calls = [];
    const fetch = async (url, options) => {
        calls.push({ url, options });
        if (url in responses) {
            const body =
                typeof responses[url] === 'function'
                    ? responses[url](url, options)
                    : responses[url];
            return { ok: true, status: 200, json: async () => body };
        }
        throw new Error(`fetch not stubbed for ${url}`);
    };
    const { sandbox, elements } = buildDomSandbox('index.html', {
        fetch,
        confirm: () => true,
    });
    loadScripts(
        sandbox,
        'common.js',
        'lightbox.js',
        'app.js',
        'duplicates-tab.js',
        'overview-tab.js',
    );
    return { sandbox, elements, calls };
}

describe('Duplicates tab state and deletion handling', () => {
    test('distinguishes an unscanned library from a completed empty scan', () => {
        const { sandbox, elements } = buildApp();

        sandbox.applyDuplicateScanState({ state: 'idle' });
        expect(elements['dup-empty-state'].hidden).toBe(false);
        expect(elements['dup-empty-state'].textContent).toMatch(/run a scan/i);

        sandbox.applyDuplicateScanState({
            state: 'complete',
            groups: [],
            total: 4,
            hashed: 4,
            skipped: 0,
            failedUrls: [],
            scannedAt: '2026-09-12T00:00:00.000Z',
        });
        expect(elements['dup-empty-state'].hidden).toBe(false);
        expect(elements['dup-empty-state'].textContent).toBe('No duplicates found.');
    });

    test('renders persisted results and reports files that could not be checked', () => {
        const { sandbox, elements } = buildApp();
        sandbox.applyDuplicateScanState({
            state: 'complete',
            groups: [{ id: 'stable', files: [personFile('a'), personFile('b')] }],
            total: 3,
            hashed: 2,
            skipped: 1,
            failedUrls: ['/media-files/broken.jpg'],
            scannedAt: '2026-09-12T00:00:00.000Z',
        });

        expect(elements['dup-groups'].children).toHaveLength(1);
        expect(elements['dup-scan-status'].textContent).toMatch(/1 could not be checked/i);
        expect(elements['dup-scan-status'].title).toContain('broken.jpg');
        expect(elements['dup-bulk-count'].textContent).toBe('1 selected');
    });

    test('does not preselect legacy visual-similarity results for deletion', () => {
        const { sandbox, elements } = buildApp();
        sandbox.applyDuplicateScanState({
            state: 'complete',
            groups: [
                {
                    id: 'visual-only',
                    files: [
                        { url: '/media-files/a.jpg', type: 'image', similarity: 100 },
                        { url: '/media-files/b.jpg', type: 'image', similarity: 91 },
                    ],
                },
            ],
            total: 2,
            hashed: 2,
            skipped: 0,
            failedUrls: [],
            scannedAt: '2026-09-12T00:00:00.000Z',
        });

        expect(elements['dup-bulk-bar'].hidden).toBe(true);
        expect(elements['dup-groups'].children[0].children[0].textContent).toBe(
            'Possible duplicates (2)',
        );
    });

    test('keeps partial batch-delete failures visible and selected', async () => {
        const a = personFile('a');
        const b = personFile('b');
        const c = personFile('c');
        const { sandbox } = buildApp({
            '/api/media/batch': {
                ok: true,
                deleted: 1,
                total: 2,
                results: [
                    { url: b.url, ok: true, rel: 'b.jpg' },
                    { url: c.url, ok: false, error: 'permission denied' },
                ],
            },
        });
        sandbox.applyDuplicateScanState({
            state: 'complete',
            groups: [{ id: 'stable', files: [a, b, c] }],
            total: 3,
            hashed: 3,
            skipped: 0,
            failedUrls: [],
            scannedAt: '2026-09-12T00:00:00.000Z',
        });

        await sandbox.bulkDeleteSelectedDuplicates();
        await flush();

        const state = vm.runInContext(
            `({
            files: dupGroups[0].files.map((file) => file.url),
            selected: Array.from(dupSelectedUrls),
        })`,
            sandbox,
        );
        expect([...state.files]).toEqual([a.url, c.url]);
        expect([...state.selected]).toEqual([c.url]);
    });
});
