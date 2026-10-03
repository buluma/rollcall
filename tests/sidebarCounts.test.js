'use strict';

// The merged Review sidebar item shows one badge for everything waiting in
// Review: new media, unknown people and quality-review/duplicate items. The
// per-queue counts stay in their own (screen-reader-only) elements.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function setUpSidebar(counts) {
  const { sandbox, elements } = buildDomSandbox('person.html', {
    window: { location: { search: '?id=p1' } },
    fetch: (url) =>
      Promise.resolve({
        ok: url === '/api/sidebar-counts',
        status: 200,
        json: async () => (url === '/api/sidebar-counts' ? counts : {}),
      }),
  });
  loadScripts(sandbox, 'common.js', 'sidebar.js');
  return elements;
}

describe('sidebar Review badge', () => {
  test('shows the sum of inbox, unknown and review counts', async () => {
    const elements = setUpSidebar({ unknown: 2, review: 3, inbox: 6 });
    await flush();
    await flush();
    expect(elements['review-count'].textContent).toBe('11');
    expect(elements['review-count'].hidden).toBe(false);
    expect(elements['review-count'].getAttribute('aria-label')).toBe('11 items to review');
    expect(elements['inbox-count'].textContent).toBe('6');
    expect(elements['unknown-count'].textContent).toBe('2');
  });

  test('hides the badge when every queue is empty', async () => {
    const elements = setUpSidebar({ unknown: 0, review: 0, inbox: 0 });
    await flush();
    await flush();
    expect(elements['review-count'].hidden).toBe(true);
  });

  test('counts the queues that are present when one is missing', async () => {
    const elements = setUpSidebar({ unknown: 1, review: 1 });
    await flush();
    await flush();
    expect(elements['review-count'].textContent).toBe('2');
  });
});
