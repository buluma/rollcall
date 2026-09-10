'use strict';

// public/person.js is a plain browser <script> (globals, not a CommonJS
// module) that talks to document/window/fetch directly — there's no jsdom
// test environment wired into this project (testEnvironment: node, see
// package.json), so this runs the real file's source in a vm context
// against a hand-rolled DOM stub covering just the element ids and node
// methods person.js/common.js actually touch, rather than pulling in a new
// devDependency for one regression test.
//
// Covers: loadTiktokProfile()'s render must not land after a newer
// loadPerson() call has already superseded it (see loadPersonRequestId) —
// a slow profile-summary scrape resolving after a *failed* reload of the
// same person must not pop the stale TikTok card back up over the error
// state that reload already rendered.

const vm = require('vm');
const fs = require('fs');
const path = require('path');

function makeElement(id) {
    return {
        id,
        hidden: false,
        innerHTML: '',
        textContent: '',
        children: [],
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {} },
        style: {},
        appendChild(child) {
            this.children.push(child);
            return child;
        },
        append(...nodes) {
            this.children.push(...nodes);
        },
        replaceChildren(...nodes) {
            this.children = nodes;
        },
        addEventListener() {},
        querySelector() {
            return null;
        },
    };
}

// Every id person.js/common.js resolve via document.getElementById at
// module-load time — missing any of these throws immediately (e.g.
// facesToggleEl.addEventListener at the bottom of person.js).
const ELEMENT_IDS = [
    'person-title',
    'person-meta',
    'title-sep',
    'person-error',
    'person-tag-list',
    'person-tag-filter',
    'person-media-grid',
    'person-empty-state',
    'person-faces-toggle',
    'person-faces-grid',
    'person-tiktok-profile',
    'person-rename-btn',
    'person-rename-row',
    'person-rename-input',
    'person-rename-save',
    'person-rename-cancel',
    'person-autoname-btn',
    'person-download-profile-btn',
    'person-download-profile-status',
    'person-favorite-btn',
    'person-select-toggle',
    'person-bulk-bar',
    'person-bulk-count',
    'person-bulk-favorite',
    'person-bulk-delete',
    'person-prev-btn',
    'person-next-btn',
    'person-merge-input',
    'person-faces-pending-bar',
    'person-faces-pending-count',
    'person-faces-confirm-reject',
    'person-faces-cancel-reject',
];

function buildSandbox() {
    const elements = {};
    for (const id of ELEMENT_IDS) elements[id] = makeElement(id);

    // One deferred pair per in-flight fetch, queued per URL (FIFO) so the
    // test can resolve/reject each call independently and out of order —
    // that's the whole point of this race.
    const pendingFetches = {};
    function fetchStub(url) {
        return new Promise((resolve, reject) => {
            (pendingFetches[url] = pendingFetches[url] || []).push({ resolve, reject });
        });
    }
    function resolveFetch(url, body) {
        const next = (pendingFetches[url] || []).shift();
        if (!next) throw new Error(`no pending fetch for ${url}`);
        next.resolve({ ok: true, status: 200, json: async () => body });
    }
    function rejectFetch(url, err) {
        const next = (pendingFetches[url] || []).shift();
        if (!next) throw new Error(`no pending fetch for ${url}`);
        next.reject(err);
    }
    // Resolves the `index`-th still-pending call to `url` (0 = oldest,
    // registration order) instead of always the oldest — lets a test resolve
    // two overlapping in-flight calls to the same URL out of order.
    function resolveFetchAt(url, index, body) {
        const queue = pendingFetches[url] || [];
        const next = queue[index];
        if (!next) throw new Error(`no pending fetch at index ${index} for ${url}`);
        queue[index] = null; // keep positions stable for the other still-pending entry
        next.resolve({ ok: true, status: 200, json: async () => body });
    }

    const sessionStore = {};
    const sandbox = {
        console,
        document: {
            title: '',
            body: { appendChild() {} },
            getElementById: (id) => elements[id] || null,
            createElement: (tag) => makeElement(`<${tag}>`),
            cookie: '',
            addEventListener() {}, // person.js's "/" shortcut listener — unexercised here
        },
        window: { location: { search: '?id=p1' } },
        sessionStorage: {
            getItem: (k) => (k in sessionStore ? sessionStore[k] : null),
            setItem: (k, v) => {
                sessionStore[k] = v;
            },
        },
        localStorage: {
            getItem: () => null,
            setItem: () => {},
        },
        fetch: fetchStub,
        URLSearchParams,
        alert() {},
        confirm: () => true,
        prompt: () => null,
    };
    vm.createContext(sandbox);
    return { sandbox, elements, sessionStore, resolveFetch, resolveFetchAt, rejectFetch };
}

function loadPersonScript(sandbox) {
    const commonSrc = fs.readFileSync(path.join(__dirname, '../public/common.js'), 'utf8');
    const personSrc = fs.readFileSync(path.join(__dirname, '../public/person.js'), 'utf8');
    vm.runInContext(commonSrc, sandbox, { filename: 'common.js' });
    vm.runInContext(personSrc, sandbox, { filename: 'person.js' });
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('person.js TikTok profile card', () => {
    it('does not render a delayed profile onto a person load that already failed', async () => {
        const { sandbox, elements, resolveFetch, rejectFetch } = buildSandbox();
        loadPersonScript(sandbox); // fires loadPerson() once, immediately (request #1)
        await flush();

        // Request #1's person fetch resolves with a file carrying a TikTok
        // handle — this kicks off loadTiktokProfile('alice', 1), whose own
        // fetch is left pending (not resolved yet) to simulate a slow scrape.
        resolveFetch('/api/media/persons/p1?limit=200&offset=0', {
            id: 'p1',
            name: 'Alice',
            count: 1,
            total: 1,
            confidence: 0.9,
            tags: [],
            faces: [],
            files: [{ url: '/media/a.jpg', author: { handle: 'alice' } }],
        });
        await flush();
        await flush();

        expect(elements['person-tiktok-profile'].hidden).toBe(true); // still loading

        // Request #2 — same person reloads (e.g. a face action) and fails.
        sandbox.loadPerson();
        await flush();
        rejectFetch('/api/media/persons/p1?limit=200&offset=0', new Error('network error'));
        await flush();
        await flush();

        expect(elements['person-error'].hidden).toBe(false);
        expect(elements['person-tiktok-profile'].hidden).toBe(true);

        // Request #1's slow profile-summary scrape finally resolves — its
        // render must be dropped, not popped on top of #2's failure state.
        resolveFetch('/tiktok/profile-summary/alice', {
            ok: true,
            uniqueId: 'alice',
            nickname: 'Alice',
            followerCount: 42,
        });
        await flush();
        await flush();

        expect(elements['person-tiktok-profile'].hidden).toBe(true);
        expect(elements['person-tiktok-profile'].innerHTML).toBe('');
    });

    it('does not let a stale overlapping response clobber a fresher cached profile', async () => {
        const { sandbox, sessionStore, resolveFetch, resolveFetchAt } = buildSandbox();
        const url = '/tiktok/profile-summary/alice';
        const person = {
            id: 'p1',
            name: 'Alice',
            count: 1,
            total: 1,
            confidence: 0.9,
            tags: [],
            faces: [],
            files: [{ url: '/media/a.jpg', author: { handle: 'alice' } }],
        };

        loadPersonScript(sandbox); // request #1, fires its own profile-summary fetch once resolved
        await flush();
        resolveFetch('/api/media/persons/p1?limit=200&offset=0', person);
        await flush();
        await flush();

        // Request #2 — same person, same handle (e.g. a tag-filter click) —
        // lands and fires its own overlapping profile-summary fetch before
        // #1's has resolved. Two calls to the same URL are now pending.
        sandbox.loadPerson();
        await flush();
        resolveFetch('/api/media/persons/p1?limit=200&offset=0', person);
        await flush();
        await flush();

        // #2 (the fresh one) resolves first.
        resolveFetchAt(url, 1, { ok: true, uniqueId: 'alice', followerCount: 100 });
        await flush();
        await flush();
        expect(JSON.parse(sessionStore['tiktok-profile:alice']).profile.followerCount).toBe(100);

        // #1 (stale — superseded before it resolved) resolves after, with
        // older data. It must not overwrite what #2 already cached.
        resolveFetchAt(url, 0, { ok: true, uniqueId: 'alice', followerCount: 1 });
        await flush();
        await flush();
        expect(JSON.parse(sessionStore['tiktok-profile:alice']).profile.followerCount).toBe(100);
    });
});
