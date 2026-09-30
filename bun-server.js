'use strict';

const path = require('node:path');
const { createFaceRoutes } = require('./lib/faceRoutes');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');
const {
  createBunRouter,
  staticDirectory,
  staticResponse,
  notFound,
  json,
  readJson,
} = require('./lib/bunRouter');
const { faceRouteOptions, getSidebarCounts, tiktokRouteOptions } = require('./server');
const { getServerHealth } = require('./lib/serverHealth');
const { createHttpAuth } = require('./lib/httpAuth');
const vaultStore = require('./lib/vaultStore');
const logger = require('./lib/logger');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8012);
const MEDIA_DIR = process.env.ROLLCALL_MEDIA_DIR || null;
const httpAuth = createHttpAuth();
const AUTH_TOKEN = httpAuth.token;
const AUTH_CONFIGURED = httpAuth.configured;
const VAULT_CONFIGURED = httpAuth.vaultConfigured;
function authMethod(request) {
  return httpAuth.authenticate(request.headers);
}
function vaultAuthMethod(request) {
  return httpAuth.vaultAuthenticate(request.headers);
}
function guarded(request) {
  if (!AUTH_TOKEN && !AUTH_CONFIGURED) return null;
  const method = httpAuth.authenticate(request.headers, true);
  if (!method) return json({ error: 'unauthorized' }, 401);
  if (!httpAuth.csrfValid(request.headers, request.method, method))
    return json({ error: 'csrf validation failed' }, 403);
  return null;
}
function authResponse(result) {
  const headers = new Headers(result.headers || {});
  for (const cookie of result.cookies || []) headers.append('Set-Cookie', cookie);
  return json(result.body, result.status, headers);
}

async function health() {
  const result = await getServerHealth(MEDIA_DIR);
  return json(result, result.ok ? 200 : 503);
}

async function login(request, server, vault = false) {
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  return authResponse(
    httpAuth.login(parsed.body?.password, server.requestIP(request)?.address, vault),
  );
}
function logout() {
  return authResponse(httpAuth.logout());
}
function vaultUnlock(request, server) {
  return login(request, server, true);
}
function vaultLock() {
  return authResponse(httpAuth.logout(true));
}

function createHandler() {
  const tiktok = createTiktokRoutes({ ...tiktokRouteOptions(), routerFactory: createBunRouter });
  const media =
    MEDIA_DIR &&
    createFaceRoutes({
      ...faceRouteOptions(),
      routerFactory: createBunRouter,
      staticFactory: staticDirectory,
    });
  return async (request, server) => {
    const start = performance.now();
    let response;
    try {
      const pathname = new URL(request.url).pathname;
      const routePath = pathname.toLowerCase();
      const isGet = request.method === 'GET' || request.method === 'HEAD';
      if (routePath === '/health' && isGet) response = await health();
      else if (routePath === '/api/auth/status' && isGet) {
        response = json({
          configured: AUTH_CONFIGURED,
          authenticated: Boolean(authMethod(request)),
        });
      } else if (routePath === '/api/auth/login' && request.method === 'POST')
        response = await login(request, server);
      else if (routePath === '/api/auth/logout' && request.method === 'POST') {
        response = guarded(request) || logout();
      } else if (routePath === '/api/vault/status' && isGet) {
        response =
          guarded(request) ||
          json({ configured: VAULT_CONFIGURED, unlocked: Boolean(vaultAuthMethod(request)) });
      } else if (routePath === '/api/vault/unlock' && request.method === 'POST') {
        response = guarded(request) || (await vaultUnlock(request, server));
      } else if (routePath === '/api/vault/lock' && request.method === 'POST') {
        response = guarded(request) || vaultLock();
      } else if (routePath === '/api/sidebar-counts' && isGet) {
        try {
          response = json(getSidebarCounts());
        } catch {
          response = json({ error: 'internal server error' }, 500);
        }
      } else if (routePath === '/tiktok' || routePath.startsWith('/tiktok/')) {
        response = guarded(request) || (await tiktok.dispatch(request, server, '/tiktok'));
      } else if (MEDIA_DIR && (routePath === '/api/media' || routePath.startsWith('/api/media/'))) {
        response = guarded(request) || (await media.dispatch(request, server, '/api/media'));
      } else if (MEDIA_DIR && routePath.startsWith('/media-files/')) {
        // Mirrors server.js's requireVaultFileAuth — the static mount below
        // is the one place that serves a vaulted file's raw bytes, so it's
        // the one place a locked vault actually has to gate, not just the
        // API's listing of what's vaulted.
        const vaultItem = VAULT_CONFIGURED
          ? vaultStore.findByRel(vaultStore.relFromUrl(pathname) || '')
          : null;
        response =
          guarded(request) ||
          (vaultItem && !vaultAuthMethod(request) ? json({ error: 'vault locked' }, 403) : null) ||
          (await staticResponse(MEDIA_DIR, pathname.slice('/media-files'.length))) ||
          notFound(request);
      } else if (MEDIA_DIR && ['GET', 'HEAD'].includes(request.method)) {
        response =
          (await staticResponse(
            path.join(__dirname, 'public'),
            pathname === '/' ? '/index.html' : pathname,
          )) || notFound(request);
      } else response = notFound(request);
    } catch (error) {
      logger.error(`request failed: ${error.stack || error.message}`);
      response = json({ error: 'internal server error' }, 500);
    }
    logger.info(
      `${request.method} ${new URL(request.url).pathname} ${response.status} ${(performance.now() - start).toFixed(1)}ms`,
    );
    return response;
  };
}

function start() {
  if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !AUTH_TOKEN && !AUTH_CONFIGURED) {
    throw new Error(`Refusing to bind to ${HOST} without browser or token auth configured`);
  }
  const server = Bun.serve({
    hostname: HOST,
    port: PORT,
    // Multipart is streamed into Formidable and retains its 50-file / 1-GiB
    // per-file limits. JSON has a separate 1-MiB limit in readJson().
    maxRequestBodySize: 50 * 1024 * 1024 * 1024,
    fetch: createHandler(),
  });
  logger.info(`Rollcall standalone server listening on ${HOST}:${server.port} (Bun)`);
  if (!AUTH_TOKEN && !AUTH_CONFIGURED)
    logger.warn('No browser or token auth configured — routes are unauthenticated.');
  if (!MEDIA_DIR)
    logger.warn('ROLLCALL_MEDIA_DIR not set — face-indexing API and UI are disabled.');
  return server;
}

module.exports = { createHandler, start };
