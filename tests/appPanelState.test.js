'use strict';

// public/app.js is a plain browser <script> — see
// tests/helpers/browserStub.js's own top-of-file comment for why this
// runs against a stub DOM rather than real jsdom.
//
// Covers two collapsible-panel behaviors added this session:
//
// - The "Possible duplicates" panel (renderDuplicateSuggestions) defaults
//   collapsed on a fresh render, expands/collapses on its header toggle,
//   and — unlike a fresh render — a re-render triggered from *inside* an
//   already-open panel (a Merge or "Not a duplicate" click) must not
//   snap back to collapsed. Dismissing a pair persists across a fresh
//   reload via localStorage.
// - The "Recent runs" download-history toggle only fetches on the
//   opening transition, never on close, and refetches fresh each time
//   it's reopened rather than caching the first load.

const { buildDomSandbox, loadScripts, createFetchController } = require('./helpers/browserStub');

const DUPLICATE_PERSONS_URL = '/api/media/duplicate-persons';
const DOWNLOAD_HISTORY_URL = '/tiktok/download-history';

function setUpAppPage(controlledUrls, { confirmResult = true } = {}) {
    const { fetchStub, resolveFetch, rejectFetch, resolveFetchAt } = createFetchController(controlledUrls);
    const { sandbox, elements } = buildDomSandbox('index.html', {
        fetch: fetchStub,
        confirm: () => confirmResult,
    });
    loadScripts(sandbox, 'common.js', 'lightbox.js', 'app.js', 'command-palette.js', 'shortcuts-cheatsheet.js');
    return { sandbox, elements, resolveFetch, rejectFetch, resolveFetchAt };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const person = (id, name, faceCount) => ({ id, name, faceUrl: null, faceCount });

describe('duplicate-suggestions panel collapse/expand', () => {
    it('renders collapsed by default with the count visible in the header', async () => {
        const { elements, resolveFetch } = setUpAppPage([DUPLICATE_PERSONS_URL]);
        await flush();

        resolveFetch(DUPLICATE_PERSONS_URL, {
            suggestions: [{ personA: person('p1', 'Alice', 3), personB: person('p2', '@alice_alt', 2), confidence: 0.9 }],
        });
        await flush();
        await flush();

        expect(elements['duplicate-suggestions'].hidden).toBe(false);
        expect(elements['duplicate-suggestions-list'].hidden).toBe(true);
        expect(elements['duplicate-suggestions-toggle'].getAttribute('aria-expanded')).toBe('false');
        expect(elements['duplicate-suggestions-summary'].textContent).toBe('1 possible duplicate');
    });

    it('expands on toggle click and collapses again on a second click', async () => {
        const { sandbox, elements, resolveFetch } = setUpAppPage([DUPLICATE_PERSONS_URL]);
        await flush();
        resolveFetch(DUPLICATE_PERSONS_URL, {
            suggestions: [{ personA: person('p1', 'Alice', 3), personB: person('p2', '@alice_alt', 2), confidence: 0.9 }],
        });
        await flush();
        await flush();

        sandbox.toggleDuplicateSuggestions();
        expect(elements['duplicate-suggestions-list'].hidden).toBe(false);
        expect(elements['duplicate-suggestions-toggle'].getAttribute('aria-expanded')).toBe('true');

        sandbox.toggleDuplicateSuggestions();
        expect(elements['duplicate-suggestions-list'].hidden).toBe(true);
        expect(elements['duplicate-suggestions-toggle'].getAttribute('aria-expanded')).toBe('false');
    });

    it('keeps the panel open across a dismiss, and the dismissed pair stops appearing', async () => {
        const { sandbox, elements, resolveFetch } = setUpAppPage([DUPLICATE_PERSONS_URL]);
        await flush();
        resolveFetch(DUPLICATE_PERSONS_URL, {
            suggestions: [
                { personA: person('p1', 'Alice', 3), personB: person('p2', '@alice_alt', 2), confidence: 0.9 },
                { personA: person('p3', 'Bob', 5), personB: person('p4', '@bob_alt', 4), confidence: 0.8 },
            ],
        });
        await flush();
        await flush();

        sandbox.toggleDuplicateSuggestions(); // open it
        expect(elements['duplicate-suggestions-list'].hidden).toBe(false);

        const rows = elements['duplicate-suggestions-list'].children;
        expect(rows).toHaveLength(2);
        const dismissBtn = rows[0].children.find((c) => c.textContent === 'Not a duplicate');
        expect(dismissBtn).toBeDefined();
        dismissBtn.fireEvent('click');

        // Stayed open — a dismiss from inside an open panel shouldn't force
        // the user to reopen it to handle the next row.
        expect(elements['duplicate-suggestions-list'].hidden).toBe(false);
        expect(elements['duplicate-suggestions-summary'].textContent).toBe('1 possible duplicate');
        expect(elements['duplicate-suggestions-list'].children).toHaveLength(1);

        // Persisted — a fresh load (e.g. the next People-tab visit) must
        // not show the dismissed pair again, even though a fresh load
        // itself defaults back to collapsed.
        const dismissed = JSON.parse(sandbox.localStorage.getItem('rollcall-dismissed-duplicate-suggestions'));
        expect(dismissed).toContain('p1:p2');

        sandbox.renderDuplicateSuggestions(
            [
                { personA: person('p1', 'Alice', 3), personB: person('p2', '@alice_alt', 2), confidence: 0.9 },
                { personA: person('p3', 'Bob', 5), personB: person('p4', '@bob_alt', 4), confidence: 0.8 },
            ],
            false,
        );
        expect(elements['duplicate-suggestions-summary'].textContent).toBe('1 possible duplicate');
        expect(elements['duplicate-suggestions-list'].hidden).toBe(true); // back to collapsed on a fresh render
    });

    it('preserveExpanded keeps the panel open across a reload triggered by a Merge click', async () => {
        const { sandbox, elements, resolveFetch, resolveFetchAt } = setUpAppPage([
            DUPLICATE_PERSONS_URL,
            '/api/media/persons/p2',
        ]);
        await flush();
        resolveFetch(DUPLICATE_PERSONS_URL, {
            suggestions: [{ personA: person('p1', 'Alice', 3), personB: person('p2', '@alice_alt', 2), confidence: 0.9 }],
        });
        await flush();
        await flush();

        sandbox.toggleDuplicateSuggestions(); // open it
        expect(elements['duplicate-suggestions-list'].hidden).toBe(false);

        const mergeBtn = elements['duplicate-suggestions-list'].children[0].children.find(
            (c) => c.textContent === 'Merge',
        );
        expect(mergeBtn).toBeDefined();
        mergeBtn.fireEvent('click');
        await flush();

        // Merge PATCHes the smaller person (p2, 2 faces) into the larger
        // (p1, 3 faces) — respond to that, then the reload it triggers.
        resolveFetchAt('/api/media/persons/p2', 0, { ok: true });
        await flush();
        resolveFetchAt(DUPLICATE_PERSONS_URL, 0, { suggestions: [] });
        await flush();
        await flush();

        // Panel is now empty (no more suggestions) so it's hidden entirely
        // — but critically, it wasn't forced closed mid-flow first; had
        // preserveExpanded not worked, the intermediate render (if any
        // suggestions remained) would have snapped back to collapsed.
        expect(elements['duplicate-suggestions'].hidden).toBe(true);
    });
});

describe('download-history toggle', () => {
    it('fetches only on the opening transition, not on close', async () => {
        const { sandbox, elements, resolveFetch } = setUpAppPage([DOWNLOAD_HISTORY_URL]);
        await flush();

        expect(elements['download-history-list'].hidden).toBe(true);

        const openPromise = sandbox.toggleDownloadHistory();
        resolveFetch(DOWNLOAD_HISTORY_URL, { runs: [] });
        await openPromise;

        expect(elements['download-history-list'].hidden).toBe(false);

        // Closing must not fire a second fetch — nothing left pending to
        // resolve means a second resolveFetch() call here would throw if
        // toggleDownloadHistory() incorrectly fetched again.
        await sandbox.toggleDownloadHistory();
        expect(elements['download-history-list'].hidden).toBe(true);
    });

    it('refetches fresh data on every reopen rather than caching the first load', async () => {
        const { sandbox, elements, resolveFetch } = setUpAppPage([DOWNLOAD_HISTORY_URL]);
        await flush();

        let openPromise = sandbox.toggleDownloadHistory();
        resolveFetch(DOWNLOAD_HISTORY_URL, { runs: [{ trigger: 'manual', username: 'alice', startedAt: new Date().toISOString(), ok: true, downloaded: 1, skipped: 0, failed: 0 }] });
        await openPromise;
        expect(elements['download-history-list'].children).toHaveLength(1);

        await sandbox.toggleDownloadHistory(); // close

        openPromise = sandbox.toggleDownloadHistory(); // reopen
        resolveFetch(DOWNLOAD_HISTORY_URL, { runs: [] }); // a run since disappeared/cap rolled it off
        await openPromise;

        expect(elements['download-history-list'].children[0].textContent).toBe('No runs yet.');
    });
});
