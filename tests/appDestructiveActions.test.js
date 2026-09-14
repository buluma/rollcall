'use strict';

// public/app.js is a plain browser <script> — see
// tests/helpers/browserStub.js's own top-of-file comment for why this
// runs against a stub DOM rather than real jsdom.
//
// Covers mergePerson()/deletePerson()/deleteMediaFile()'s confirm() gate:
// a declined confirm must not fire the destructive request at all (no
// PATCH/DELETE call), and an accepted one must send the right method/body
// to the right endpoint. deleteMediaFile()'s return value in particular is
// a real contract lightbox.js's delete shortcut depends on (see its own
// comment) to decide whether to advance/close — a cancelled confirm or a
// failed request must both come back `false`, only a real deletion `true`.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

// Records every fetch call (url + options) instead of a URL allowlist —
// these tests need to assert a URL was *never* called (the declined-
// confirm case), not just control one endpoint's timing.
function makeRecordingFetch(responses = {}) {
    const calls = [];
    async function fetchStub(url, options) {
        calls.push({ url, options });
        const response = responses[url];
        if (response instanceof Error) throw response;
        if (response && response.__httpError) {
            return { ok: false, status: response.status, json: async () => response.body };
        }
        if (response !== undefined) return { ok: true, status: 200, json: async () => response };
        // Every other init-time fetch this page fires is already wrapped
        // in its own try/catch (see createFetchController's own comment
        // in browserStub.js for the same reasoning) — reject so the test
        // isn't left waiting on something it doesn't care about.
        throw new Error(`fetch not stubbed for ${url}`);
    }
    return { fetchStub, calls };
}

// A resolved-but-non-ok response (fetchJson throws on !res.ok, see
// common.js) — distinct from a rejected fetchStub call (a network-level
// failure). deleteMediaFile()'s catch block treats both the same way, but
// they're genuinely different failure modes worth covering separately.
function httpError(status, body = {}) {
    return { __httpError: true, status, body };
}

// Stronger than checking one URL was never hit: no destructive method at
// all should have fired, so a future code path that happens to GET the
// same URL for something unrelated can't make a declined-confirm test
// pass for the wrong reason.
function noDestructiveCallMade(calls) {
    return !calls.some((c) => c.options?.method === 'PATCH' || c.options?.method === 'DELETE');
}

function setUpAppPage({ confirmResult, responses = {} }) {
    const { fetchStub, calls } = makeRecordingFetch(responses);
    const { sandbox, elements } = buildDomSandbox('index.html', {
        fetch: fetchStub,
        confirm: () => confirmResult,
    });
    loadScripts(
        sandbox,
        'common.js',
        'lightbox.js',
        'app.js',
        'overview-tab.js',
        'command-palette.js',
        'shortcuts-cheatsheet.js',
    );
    return { sandbox, elements, calls };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('mergePerson', () => {
    const PERSON_URL = '/api/media/persons/p1';

    it('sends no PATCH when the confirm is declined', async () => {
        const { sandbox, calls } = setUpAppPage({ confirmResult: false });
        await flush();
        calls.length = 0; // drop whatever init() itself fired

        await sandbox.mergePerson('p1', 'p2');

        expect(noDestructiveCallMade(calls)).toBe(true);
    });

    it('PATCHes mergeInto when the confirm is accepted', async () => {
        const { sandbox, calls } = setUpAppPage({
            confirmResult: true,
            responses: { [PERSON_URL]: { ok: true } },
        });
        await flush();
        calls.length = 0;

        await sandbox.mergePerson('p1', 'p2');

        const call = calls.find((c) => c.url === PERSON_URL);
        expect(call).toBeDefined();
        expect(call.options.method).toBe('PATCH');
        expect(JSON.parse(call.options.body)).toEqual({ mergeInto: 'p2' });
    });
});

describe('deletePerson', () => {
    const PERSON_URL = '/api/media/persons/p1';

    it('sends no DELETE when the confirm is declined', async () => {
        const { sandbox, calls } = setUpAppPage({ confirmResult: false });
        await flush();
        calls.length = 0;

        await sandbox.deletePerson('p1', 'Alice');

        expect(noDestructiveCallMade(calls)).toBe(true);
    });

    it('DELETEs when the confirm is accepted', async () => {
        const { sandbox, calls } = setUpAppPage({
            confirmResult: true,
            responses: { [PERSON_URL]: { ok: true } },
        });
        await flush();
        calls.length = 0;

        await sandbox.deletePerson('p1', 'Alice');

        const call = calls.find((c) => c.url === PERSON_URL);
        expect(call).toBeDefined();
        expect(call.options.method).toBe('DELETE');
    });
});

describe('deleteMediaFile', () => {
    const MEDIA_URL = '/api/media/media';
    const fileUrl = '/media-files/a.jpg';

    it('returns false and sends no DELETE when the confirm is declined', async () => {
        const { sandbox, calls } = setUpAppPage({ confirmResult: false });
        await flush();
        calls.length = 0;

        const result = await sandbox.deleteMediaFile(fileUrl);

        expect(result).toBe(false);
        expect(noDestructiveCallMade(calls)).toBe(true);
    });

    it('returns true and DELETEs the right url when the confirm is accepted and the request succeeds', async () => {
        const { sandbox, calls } = setUpAppPage({
            confirmResult: true,
            responses: { [MEDIA_URL]: { ok: true } },
        });
        await flush();
        calls.length = 0;

        const result = await sandbox.deleteMediaFile(fileUrl);

        expect(result).toBe(true);
        const call = calls.find((c) => c.url === MEDIA_URL);
        expect(call).toBeDefined();
        expect(call.options.method).toBe('DELETE');
        expect(JSON.parse(call.options.body)).toEqual({ url: fileUrl });
    });

    it('returns false (not true) when the confirm is accepted but the request throws (network failure)', async () => {
        const { sandbox } = setUpAppPage({
            confirmResult: true,
            responses: { [MEDIA_URL]: new Error('storage error') },
        });
        await flush();

        const result = await sandbox.deleteMediaFile(fileUrl);

        expect(result).toBe(false);
    });

    it('returns false (not true) when the confirm is accepted but the server responds with a non-ok status', async () => {
        const { sandbox } = setUpAppPage({
            confirmResult: true,
            responses: { [MEDIA_URL]: httpError(500, { error: 'disk full' }) },
        });
        await flush();

        const result = await sandbox.deleteMediaFile(fileUrl);

        expect(result).toBe(false);
    });
});
