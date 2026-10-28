'use strict';

const { getServerHealth } = require('./serverHealth');
const vaultStore = require('./vaultStore');
const { resolveMediaPath, createPersistencePathGuard } = require('./mediaPath');
const { DATA_DIR } = require('./sqliteStore');
const { sendResult } = require('./httpTransport');

function authorizeRequest(auth, headers, method, { csrf = true } = {}) {
  if (auth.token || auth.configured) {
    const authenticatedBy = auth.authenticate(headers, true);
    if (!authenticatedBy) return { status: 401, body: { error: 'unauthorized' } };
    if (csrf && !auth.csrfValid(headers, method, authenticatedBy))
      return { status: 403, body: { error: 'csrf validation failed' } };
  }
  return null;
}

function authorizeMediaPath(auth, headers, mediaDir, rawPath, persistencePathGuard) {
  const target = resolveMediaPath(mediaDir, rawPath);
  if (!target) return { denied: { status: 400, body: { error: 'invalid media path' } } };
  const isPersistencePath = persistencePathGuard || createPersistencePathGuard(mediaDir, DATA_DIR);
  if (target.exists && isPersistencePath(target.absolute)) {
    return { denied: { status: 404, body: { error: 'not found' } } };
  }
  if (
    auth.vaultConfigured &&
    !auth.vaultAuthenticate(headers) &&
    vaultStore.findMediaItem(mediaDir, target.rel)
  ) {
    return { denied: { status: 403, body: { error: 'vault locked' } } };
  }
  if (!target.exists) return { denied: { status: 404, body: { error: 'not found' } } };
  return { target };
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
    return { body: { configured: auth.configured, authenticated: Boolean(via), via } };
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
  if (mediaDir)
    route('get', '/api/sidebar-counts', false, (req) => ({ body: getSidebarCounts(req) }));
  return router;
}

// API prefixes are reserved before the public shell in both runtimes.
function serverMounts(mediaDir, publicDir) {
  return [
    { prefix: '/tiktok', kind: 'tiktok', protected: true },
    ...(mediaDir
      ? [
          { prefix: '/api/media', kind: 'media', protected: true },
          {
            prefix: '/media-files',
            kind: 'files',
            root: mediaDir,
            protected: true,
            csrf: false,
            vault: true,
          },
          { prefix: '/', kind: 'files', root: publicDir, protected: false },
        ]
      : []),
  ];
}

module.exports = { authorizeRequest, authorizeMediaPath, createServerRoutes, serverMounts };
