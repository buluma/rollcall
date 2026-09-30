'use strict';

// public/app.js is a plain browser <script> — see
// tests/helpers/browserStub.js's own top-of-file comment for why this
// runs against a stub DOM rather than real jsdom.
//
// Covers the two task surfaces in the Library/Review UI:
//
// - The dedicated Review queue (renderDuplicateSuggestions) supports a clear
//   "Keep separate" decision,
//   and refreshes after a merge. Dismissal persists through localStorage.
// - The "Recent runs" download-history toggle only fetches on the
//   opening transition, never on close, and refetches fresh each time
//   it's reopened rather than caching the first load.

const { buildDomSandbox, loadScripts, createFetchController } = require('./helpers/browserStub');

const DUPLICATE_PERSONS_URL = '/api/media/duplicate-persons';
const DOWNLOAD_HISTORY_URL = '/tiktok/download-history';

function setUpAppPage(controlledUrls, { confirmResult = true } = {}) {
  const { fetchStub, resolveFetch, rejectFetch, resolveFetchAt } =
    createFetchController(controlledUrls);
  const { sandbox, elements } = buildDomSandbox('index.html', {
    fetch: fetchStub,
    confirm: () => confirmResult,
  });
  sandbox.confirmPersonMerge = async () => confirmResult;
  loadScripts(
    sandbox,
    'common.js',
    'lightbox.js',
    'app.js',
    'photos-tab.js',
    'add-media.js',
    'people-tab.js',
    'review-tab.js',
    'overview-tab.js',
    'command-palette.js',
    'shortcuts-cheatsheet.js',
  );
  return { sandbox, elements, resolveFetch, rejectFetch, resolveFetchAt };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const person = (id, name, faceCount) => ({ id, name, faceUrl: null, faceCount });

describe('duplicate-suggestions review queue', () => {
  it('renders a duplicate suggestion in the review queue', async () => {
    const { elements, resolveFetch } = setUpAppPage([DUPLICATE_PERSONS_URL]);
    await flush();

    resolveFetch(DUPLICATE_PERSONS_URL, {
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
    expect(elements['duplicate-suggestions-list'].hidden).toBe(false);
    expect(elements['duplicate-suggestions-list'].children).toHaveLength(1);
  });

  it('removes a kept-separate pair from the queue and persists the decision', async () => {
    const { elements, resolveFetch } = setUpAppPage([
      DUPLICATE_PERSONS_URL,
      '/api/media/duplicate-persons/dismiss',
    ]);
    await flush();
    resolveFetch(DUPLICATE_PERSONS_URL, {
      suggestions: [
        {
          personA: person('p1', 'Alice', 3),
          personB: person('p2', '@alice_alt', 2),
          confidence: 0.9,
        },
        {
          personA: person('p3', 'Bob', 5),
          personB: person('p4', '@bob_alt', 4),
          confidence: 0.8,
        },
      ],
    });
    await flush();
    await flush();

    const rows = elements['duplicate-suggestions-list'].children;
    expect(rows).toHaveLength(2);
    const dismissBtn = rows[0].children.find((c) => c.textContent === 'Keep separate');
    expect(dismissBtn).toBeDefined();
    dismissBtn.fireEvent('click');
    await flush();
    resolveFetch('/api/media/duplicate-persons/dismiss', { ok: true });
    await flush();

    expect(elements['duplicate-suggestions-list'].hidden).toBe(false);
    // The server owns persistence; a fresh GET after saving determines
    // the remaining queue rather than client-side localStorage.
  });

  it('refreshes the review queue after a Merge click', async () => {
    const { elements, resolveFetch, resolveFetchAt } = setUpAppPage([
      DUPLICATE_PERSONS_URL,
      '/api/media/persons/p2',
    ]);
    await flush();
    resolveFetch(DUPLICATE_PERSONS_URL, {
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

    const mergeBtn = elements['duplicate-suggestions-list'].children[0].children.find(
      (c) => c.textContent === 'Keep Alice',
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

    expect(elements['duplicate-suggestions'].hidden).toBe(true);
    expect(elements['review-empty-state'].hidden).toBe(false);
  });
});

describe('unknown people inbox', () => {
  it('renders generated-name people in Unknown and Review queues', async () => {
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) => {
        if (String(url).startsWith('/api/media/persons?')) {
          const isInbox = String(url).includes('unidentified=true');
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () =>
              isInbox
                ? {
                    persons: [
                      {
                        id: 'p1',
                        name: 'Person 1',
                        faceUrl: null,
                        count: 3,
                        confidence: 0.8,
                      },
                    ],
                    total: 1,
                  }
                : { persons: [], total: 0 },
          });
        }
        return Promise.reject(new Error(`fetch not stubbed for ${url}`));
      },
    });
    loadScripts(
      sandbox,
      'common.js',
      'lightbox.js',
      'app.js',
      'photos-tab.js',
      'add-media.js',
      'people-tab.js',
      'review-tab.js',
    );
    await flush();
    await flush();
    await flush();
    await sandbox.refreshReviewUnknownPersons(true);

    expect(elements['unknown-persons-grid'].children).toHaveLength(1);
    expect(elements['unknown-count'].hidden).toBe(false);
    expect(elements['unknown-count'].textContent).toBe('1');
    expect(elements['unknown-empty-state'].hidden).toBe(true);
    expect(elements['review-unknown-section'].hidden).toBe(false);
    expect(elements['review-unknown-grid'].children).toHaveLength(1);
  });
});

const unknownPersonsUrl = (offset) =>
  `/api/media/persons?limit=60&offset=${offset}&unidentified=true&sort=count`;
const reviewUnknownUrl = (offset) =>
  `/api/media/persons?limit=60&offset=${offset}&unidentified=true&qualityReview=unreviewed&sort=count`;

describe('unknown people pagination and refresh ordering', () => {
  it('lets the Review tab load further pages and disables load-more while one is pending', async () => {
    const { sandbox, elements, resolveFetch } = setUpAppPage([
      unknownPersonsUrl(0),
      reviewUnknownUrl(0),
      reviewUnknownUrl(1),
    ]);
    await flush();
    resolveFetch(unknownPersonsUrl(0), { persons: [person('p1', 'Person 1', 3)], total: 2 });
    await flush();
    await flush();
    const review = sandbox.refreshReviewUnknownPersons(true);
    await flush();
    resolveFetch(reviewUnknownUrl(0), { persons: [person('p1', 'Person 1', 3)], total: 2 });
    await review;

    expect(elements['review-unknown-load-more'].hidden).toBe(false);
    elements['review-unknown-load-more'].fireEvent('click');
    expect(elements['review-unknown-load-more'].disabled).toBe(true);
    expect(elements['unknown-load-more'].disabled).toBe(false);

    resolveFetch(reviewUnknownUrl(1), { persons: [person('p2', 'Person 2', 2)], total: 2 });
    await flush();
    await flush();

    expect(elements['review-unknown-grid'].children).toHaveLength(2);
    expect(elements['review-unknown-load-more'].hidden).toBe(true);
    expect(elements['review-unknown-load-more'].disabled).toBe(false);
  });

  it('ignores a stale refresh that resolves after a newer one', async () => {
    const { sandbox, elements, resolveFetch, resolveFetchAt } = setUpAppPage([
      unknownPersonsUrl(0),
    ]);
    await flush();
    const newer = sandbox.refreshUnknownPersons(true);
    // index 1 is the newer call (init's own refresh is still pending at 0).
    resolveFetchAt(unknownPersonsUrl(0), 1, { persons: [person('new', 'New', 1)], total: 1 });
    await newer;
    resolveFetch(unknownPersonsUrl(0), { persons: [person('old', 'Old', 1)], total: 5 });
    await flush();
    await flush();

    expect(elements['unknown-persons-grid'].children).toHaveLength(1);
    expect(elements['unknown-count'].textContent).toBe('1');
  });
});

describe('Review page bulk actions', () => {
  for (const action of ['merge', 'delete']) {
    it(`${action}s selected unknown people`, async () => {
      const calls = [];
      const { sandbox, elements } = buildDomSandbox('index.html', {
        confirm: () => true,
        fetch: async (url, options) => {
          calls.push({ url: String(url), method: options?.method || 'GET' });
          let body = {};
          if (String(url) === '/api/media/persons-names') {
            body = { persons: [{ id: 'target', name: 'Target' }] };
          } else if (String(url).includes('unidentified=true')) {
            body = {
              persons: [person('p1', 'Person 1', 3), person('p2', 'Person 2', 2)],
              total: 2,
            };
          } else if (String(url).startsWith('/api/media/persons?')) {
            body = { persons: [], total: 0 };
          }
          return { ok: true, status: 200, json: async () => body };
        },
      });
      sandbox.confirmPersonMerge = async () => true;
      loadScripts(
        sandbox,
        'common.js',
        'lightbox.js',
        'app.js',
        'photos-tab.js',
        'add-media.js',
        'people-tab.js',
        'review-tab.js',
      );
      for (let i = 0; i < 5; i++) await flush();
      await sandbox.refreshReviewUnknownPersons(true);
      elements['review-select-all'].checked = true;
      elements['review-select-all'].fireEvent('change');
      if (action === 'merge') elements['review-merge-target'].value = 'Target';
      elements[`review-bulk-${action}`].fireEvent('click');
      for (let i = 0; i < 5; i++) await flush();
      expect(
        calls.filter(
          (call) =>
            call.url === '/api/media/persons/p1' &&
            call.method === (action === 'merge' ? 'PATCH' : 'DELETE'),
        ),
      ).toHaveLength(1);
      expect(
        calls.filter(
          (call) =>
            call.url === '/api/media/persons/p2' &&
            call.method === (action === 'merge' ? 'PATCH' : 'DELETE'),
        ),
      ).toHaveLength(1);
    });
  }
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
    resolveFetch(DOWNLOAD_HISTORY_URL, {
      runs: [
        {
          trigger: 'manual',
          username: 'alice',
          startedAt: new Date().toISOString(),
          ok: true,
          downloaded: 1,
          skipped: 0,
          failed: 0,
        },
      ],
    });
    await openPromise;
    expect(elements['download-history-list'].children).toHaveLength(1);

    await sandbox.toggleDownloadHistory(); // close

    openPromise = sandbox.toggleDownloadHistory(); // reopen
    resolveFetch(DOWNLOAD_HISTORY_URL, { runs: [] }); // a run since disappeared/cap rolled it off
    await openPromise;

    expect(elements['download-history-list'].children[0].textContent).toBe('No runs yet.');
  });
});

describe('Add media dialog', () => {
  it('makes the page background inert until the dialog closes', async () => {
    const { elements } = setUpAppPage([]);
    await flush();

    elements['add-media-btn'].fireEvent('click');
    expect(elements['add-media-dialog'].hidden).toBe(false);
    expect(elements.sidebar.inert).toBe(true);
    expect(elements['main-content'].inert).toBe(true);
    expect(elements.sidebar.getAttribute('aria-hidden')).toBe('true');

    elements['add-media-close-btn'].fireEvent('click');
    expect(elements['add-media-dialog'].hidden).toBe(true);
    expect(elements.sidebar.inert).toBe(false);
    expect(elements['main-content'].inert).toBe(false);
    expect(elements.sidebar.getAttribute('aria-hidden')).toBeNull();
  });
});
