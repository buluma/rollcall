'use strict';

// The sidebar auth action must say how the browser is actually authenticated:
// a stored API token grants full access, so it can't be labelled "Sign in".

const { buildDomSandbox, loadScripts } = require('./helpers/browserStub');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function setUpSidebar(status, { storedToken = '' } = {}) {
  const calls = [];
  const reload = jest.fn();
  const { sandbox, elements } = buildDomSandbox('person.html', {
    window: { location: { search: '?id=p1', reload } },
    fetch: (url, options = {}) => {
      calls.push({ url, options });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => (url === '/api/auth/status' ? status : {}),
      });
    },
  });
  const label = { textContent: 'Sign in' };
  elements['auth-action-btn'].querySelector = (selector) =>
    selector === '.sidebar-label' ? label : null;
  if (storedToken) sandbox.localStorage.setItem('indexerToken', storedToken);
  loadScripts(sandbox, 'common.js', 'sidebar.js');
  return { sandbox, elements, label, calls, reload };
}

describe('sidebar auth action', () => {
  test('offers Forget token, not Sign in, when a token is what authenticates', async () => {
    const { elements, label } = setUpSidebar({
      configured: false,
      authenticated: true,
      via: 'token',
    });
    await flush();
    await flush();
    expect(label.textContent).toBe('Forget token');
    expect(elements['auth-action-btn'].hidden).toBe(false);
  });

  test('shows the action for a token when browser passwords are not configured', async () => {
    const { elements, label } = setUpSidebar({
      configured: false,
      authenticated: true,
      via: 'token',
    });
    await flush();
    await flush();
    expect(label.textContent).toBe('Forget token');
    expect(elements['auth-action-btn'].hidden).toBe(false);
  });

  test('keeps Sign out for a password session and Sign in when signed out', async () => {
    const session = setUpSidebar({ configured: true, authenticated: true, via: 'session' });
    await flush();
    await flush();
    expect(session.label.textContent).toBe('Sign out');

    const anonymous = setUpSidebar({ configured: true, authenticated: false, via: null });
    await flush();
    await flush();
    expect(anonymous.label.textContent).toBe('Sign in');
  });

  test('sends the stored token with the status request', async () => {
    const { calls } = setUpSidebar(
      { configured: false, authenticated: true, via: 'token' },
      { storedToken: 'tok-123' },
    );
    await flush();
    await flush();
    const status = calls.find((call) => call.url === '/api/auth/status');
    expect(status.options.headers).toEqual({ 'X-Indexer-Token': 'tok-123' });
  });

  test('drops a leftover token when browser password auth is configured', async () => {
    const { sandbox, elements, label, calls } = setUpSidebar(
      { configured: true, authenticated: false, via: null },
      { storedToken: 'tok-123' },
    );
    await flush();
    await flush();
    await flush();
    expect(sandbox.localStorage.getItem('indexerToken')).toBeNull();
    expect(sandbox.document.cookie).toContain('Max-Age=0');
    const statusCalls = calls.filter((call) => call.url === '/api/auth/status');
    expect(statusCalls[0].options.headers).toEqual({ 'X-Indexer-Token': 'tok-123' });
    expect(statusCalls[statusCalls.length - 1].options.headers).toEqual({});
    expect(label.textContent).toBe('Sign in');
    expect(elements['auth-action-btn'].hidden).toBe(false);
  });

  test('Forget token clears the stored token and the cookie, then reloads', async () => {
    const { sandbox, elements, reload } = setUpSidebar(
      { configured: false, authenticated: true, via: 'token' },
      { storedToken: 'tok-123' },
    );
    await flush();
    await flush();
    elements['auth-action-btn'].click();
    await flush();
    await flush();
    expect(sandbox.localStorage.getItem('indexerToken')).toBeNull();
    expect(sandbox.document.cookie).toContain('indexer_token=; ');
    expect(sandbox.document.cookie).toContain('Max-Age=0');
    expect(reload).toHaveBeenCalled();
  });
});
