'use strict';

// public/app.js is a plain browser <script> — see
// tests/helpers/browserStub.js's own top-of-file comment for why this
// runs against a stub DOM rather than real jsdom.
//
// Covers: loadDuplicateSuggestions() fires from both init() and every
// People/Review-tab switch (see app.js's own comment on duplicateSuggestionsRequestId)
// — a slow first call whose response lands after a second, faster call
// must not overwrite (or blank out, on the failure path) what the fresher
// call already rendered. Same stale-request-guard pattern as
// tests/personTiktokProfile.test.js's loadPersonRequestId coverage, for a
// different call site.

const { buildDomSandbox, loadScripts, createFetchController } = require('./helpers/browserStub');

const DUPLICATE_PERSONS_URL = '/api/media/duplicate-persons';

function setUpAppPage() {
    const { fetchStub, resolveFetchAt, rejectFetchAt } = createFetchController([
        DUPLICATE_PERSONS_URL,
    ]);
    const { sandbox, elements } = buildDomSandbox('index.html', { fetch: fetchStub });
    loadScripts(
        sandbox,
        'common.js',
        'lightbox.js',
        'app.js',
        'overview-tab.js',
        'command-palette.js',
        'shortcuts-cheatsheet.js',
    );
    return { sandbox, elements, resolveFetchAt, rejectFetchAt };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const person = (id, name, faceCount) => ({ id, name, faceUrl: null, faceCount });

describe('app.js loadDuplicateSuggestions stale-request guard', () => {
    it('does not let a slow first call overwrite what a faster, newer call already rendered', async () => {
        const { sandbox, elements, resolveFetchAt } = setUpAppPage();
        await flush(); // init()'s own loadDuplicateSuggestions() call fires here (call #1 / index 0, left pending)

        // Call #2 (index 1) — e.g. a second People-tab switch — fires
        // before #1 resolves. Both are now pending against the same URL.
        sandbox.loadDuplicateSuggestions();
        await flush();

        // #2 (the fresh one) resolves first, with real data.
        resolveFetchAt(DUPLICATE_PERSONS_URL, 1, {
            suggestions: [
                {
                    personA: person('p1', 'Alice', 3),
                    personB: person('p2', '@alice_alt', 2),
                    confidence: 0.9,
                },
            ],
        });
        await flush();
        await flush();

        expect(elements['duplicate-suggestions'].hidden).toBe(false);
        expect(elements['review-count'].textContent).toBe('1');

        // #1 (stale — superseded before it resolved) resolves after, with
        // different data. It must not overwrite what #2 already rendered.
        resolveFetchAt(DUPLICATE_PERSONS_URL, 0, {
            suggestions: [
                {
                    personA: person('p3', 'Bob', 5),
                    personB: person('p4', '@bob_alt', 4),
                    confidence: 0.8,
                },
                {
                    personA: person('p5', 'Carol', 1),
                    personB: person('p6', '@carol_alt', 1),
                    confidence: 0.7,
                },
            ],
        });
        await flush();
        await flush();

        expect(elements['review-count'].textContent).toBe('1');
    });

    it('does not let a stale failure blank out a newer call’s successful render', async () => {
        const { sandbox, elements, resolveFetchAt, rejectFetchAt } = setUpAppPage();
        await flush(); // call #1 / index 0, left pending

        sandbox.loadDuplicateSuggestions(); // call #2 / index 1
        await flush();

        // #2 (fresh) resolves successfully first.
        resolveFetchAt(DUPLICATE_PERSONS_URL, 1, {
            suggestions: [
                {
                    personA: person('p1', 'Alice', 3),
                    personB: person('p2', '@alice_alt', 2),
                    confidence: 0.9,
                },
            ],
        });
        await flush();
        await flush();
        expect(elements['duplicate-suggestions'].hidden).toBe(false);

        // #1 (stale) fails after. Its catch-path render (an empty list,
        // hiding the panel) must not clobber #2's already-rendered result.
        rejectFetchAt(DUPLICATE_PERSONS_URL, 0, new Error('network error'));
        await flush();
        await flush();

        expect(elements['duplicate-suggestions'].hidden).toBe(false);
        expect(elements['review-count'].textContent).toBe('1');
    });
});
