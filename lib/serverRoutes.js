'use strict';

const { getServerHealth } = require('./serverHealth');
const vaultStore = require('./vaultStore');
const { sendResult } = require('./httpTransport');
const path = require('node:path');

function authorizeRequest(auth, headers, method, { csrf = true, vaultPath } = {}) {
  if (auth.token || auth.configured) {
    const authenticatedBy = auth.authenticate(headers, true);
    if (!authenticatedBy) return { status: 401, body: { error: 'unauthorized' } };
    if (csrf && !auth.csrfValid(headers, method, authenticatedBy))
      return { status: 403, body: { error: 'csrf validation failed' } };
  }
  if (vaultPath && auth.vaultConfigured && !auth.vaultAuthenticate(headers)) {
    let rel;
    try {
      rel = path.posix
        .normalize('/' + decodeURIComponent(vaultPath.slice('/media-files/'.length)))
        .slice(1);
    } catch {
      return { status: 400, body: { error: 'invalid path' } };
    }
    if (vaultStore.isVaulted(rel)) return { status: 403, body: { error: 'vault locked' } };
  }
  return null;
}

function createServerRoutes({ routerFactory, auth, mediaDir, getSidebarCounts }) {
  const router = routerFactory();
  const headers = (req) => ({ get: (name) => req.get(name) });
  function route(method, path, guarded, handler) {
    router[method](path, async (req, res) => {
      try {
        const denied = guarded && authorizeRequest(auth, headers(req), req.method);
        if (denied) return sendResult(res, denied);
        return sendResult(res, await handler(req));
      } catch {
        return sendResult(res, { status: 500, body: { error: 'internal server error' } });
      }
    });
  }
  route('get', '/health', false, async () => {
    const health = await getServerHealth(mediaDir);
    return { status: health.ok ? 200 : 503, body: health };
  });
  // `via` mirrors authorizeRequest(): a token (header or indexer_token cookie)
  // grants the same access as a password session, so the UI must say so.
  route('get', '/api/auth/status', false, (req) => {
    const via = auth.authenticate(headers(req), true);
    return {
      body: {
        configured: auth.configured,
        required: Boolean(auth.token || auth.configured),
        authenticated: Boolean(via),
        via,
      },
    };
  });
  route('post', '/api/auth/login', false, (req) => auth.login(req.body?.password, req.ip));
  route('post', '/api/auth/logout', true, () => auth.logout());
  route('get', '/api/vault/status', true, (req) => ({
    body: {
      configured: auth.vaultConfigured,
      unlocked: Boolean(auth.vaultAuthenticate(headers(req))),
    },
  }));
  route('post', '/api/vault/unlock', true, (req) => auth.login(req.body?.password, req.ip, true));
  route('post', '/api/vault/lock', true, () => auth.logout(true));
  if (mediaDir) route('get', '/api/sidebar-counts', true, () => ({ body: getSidebarCounts() }));
  return router;
}

// The indexer is API-only: the browser UI is the separate SvelteKit web
// service (web/), so nothing is mounted at "/".
function serverMounts(mediaDir) {
  return [
    { prefix: '/tiktok', kind: 'tiktok', protected: true },
    ...(mediaDir
      ? [
          { prefix: '/api/media', kind: 'media', protected: true },
          // Send to Telegram (RC-114); its routes 404 unless it is configured.
          { prefix: '/api/telegram', kind: 'telegram', protected: true },
          {
            prefix: '/media-files',
            kind: 'files',
            root: mediaDir,
            protected: true,
            csrf: false,
            vault: true,
          },
        ]
      : []),
  ];
}

module.exports = { authorizeRequest, createServerRoutes, serverMounts };
