'use strict';

// public/maintenance-tab.js reads four independent status endpoints; these
// cover that one unavailable endpoint doesn't blank the rest, and that
// failures are spelled out rather than only tinting an "Idle" label.

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

function respond(body) {
  return Promise.resolve({ ok: true, status: 200, json: async () => body });
}

async function loadRows(bodies) {
  const { sandbox, elements } = buildDomSandbox('index.html', {
    fetch: (url) => {
      const body = bodies[url];
      if (body instanceof Error) return Promise.reject(body);
      return respond(body);
    },
  });
  loadScripts(sandbox, 'common.js', 'maintenance-tab.js');
  await sandbox.loadMaintenanceStatus();
  return elements['maintenance-jobs'].children.map((row) => ({
    title: row.children[0].textContent,
    detail: row.children[1].textContent,
    isError: row.children[1].className === 'maintenance-error',
  }));
}

const IDLE = {
  '/api/media/index-status': { running: false, error: null },
  '/api/media/duplicates/status': { state: 'idle' },
  '/tiktok/download-profile/status': { running: false },
  '/tiktok/download-history': { runs: [] },
};

describe('maintenance status', () => {
  it('reports every job as idle when nothing has run', async () => {
    const rows = await loadRows(IDLE);
    expect(rows.map((r) => r.detail)).toEqual([
      'Idle',
      'No scan running',
      'Idle',
      'No recorded runs yet',
    ]);
    expect(rows.some((r) => r.isError)).toBe(false);
  });

  it('spells out failures instead of only flagging an idle label', async () => {
    const rows = await loadRows({
      '/api/media/index-status': { running: false, error: 'sidecar down' },
      '/api/media/duplicates/status': { state: 'failed', error: 'disk unreadable' },
      '/tiktok/download-profile/status': { running: true, done: 2, total: 5, failed: 1 },
      '/tiktok/download-history': {
        runs: [{ trigger: 'favorites', ok: false, downloaded: 1, skipped: 2, error: 'quota' }],
      },
    });
    expect(rows.map((r) => r.detail)).toEqual([
      'Failed: sidecar down',
      'Scan failed: disk unreadable',
      'Downloading: 2/5, 1 failed',
      'favorites: 1 downloaded, 2 skipped (quota)',
    ]);
    expect(rows.map((r) => r.isError)).toEqual([true, true, false, true]);
  });

  it('keeps the other rows when one endpoint is unavailable', async () => {
    const rows = await loadRows({
      ...IDLE,
      '/tiktok/download-profile/status': new Error('HTTP 404'),
      '/tiktok/download-history': new Error('HTTP 404'),
    });
    expect(rows).toHaveLength(4);
    expect(rows[0].detail).toBe('Idle');
    expect(rows[2]).toMatchObject({ detail: 'Status unavailable: HTTP 404', isError: true });
    expect(rows[3].isError).toBe(true);
  });

  it('collapses a multi-account download error into a countable list', async () => {
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) =>
        respond(
          url === '/tiktok/download-history'
            ? {
                runs: [
                  {
                    trigger: 'favorites',
                    ok: false,
                    downloaded: 33,
                    skipped: 509,
                    error: '@a: secUid_not_found; @b: secUid_not_found; @c: 2 file(s) failed',
                  },
                ],
              }
            : IDLE[url],
        ),
    });
    loadScripts(sandbox, 'common.js', 'maintenance-tab.js');
    await sandbox.loadMaintenanceStatus();
    const row = elements['maintenance-jobs'].children[3];
    expect(row.children[1].textContent).toBe('favorites: 33 downloaded, 509 skipped, 3 errors');
    expect(row.children[1].className).toBe('maintenance-error');
    const list = row.children[2];
    expect(list.children[0].textContent).toBe('Show errors');
    expect(list.children[1].children.map((item) => item.textContent)).toEqual([
      '@a: secUid_not_found',
      '@b: secUid_not_found',
      '@c: 2 file(s) failed',
    ]);
  });

  it('explains why Vault-gated maintenance results are hidden', async () => {
    const { sandbox, elements } = buildDomSandbox('index.html', {
      fetch: (url) =>
        url in IDLE
          ? respond(IDLE[url])
          : Promise.resolve({
              ok: false,
              status: 403,
              json: async () => ({ error: 'Unlock Vault first' }),
            }),
    });
    loadScripts(sandbox, 'common.js', 'maintenance-tab.js');
    await sandbox.loadMaintenanceStatus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const message = 'Locked: results can include Vault items. Unlock the Vault to see them.';
    expect(elements['operation-history'].textContent).toBe(message);
    expect(elements['similar-status'].textContent).toBe(message);
  });
});
