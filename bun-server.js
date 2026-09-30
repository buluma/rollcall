'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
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
const faceSidecar = require('./lib/faceSidecarClient');
const auth = require('./lib/auth');
const vaultStore = require('./lib/vaultStore');
const logger = require('./lib/logger');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8012);
const MEDIA_DIR = process.env.ROLLCALL_MEDIA_DIR || null;
const AUTH_TOKEN = process.env.INDEXER_AUTH_TOKEN || null;
const PASSWORD_HASH = process.env.ROLLCALL_AUTH_PASSWORD_HASH || null;
const SESSION_SECRET = process.env.ROLLCALL_SESSION_SECRET || null;
const AUTH_CONFIGURED = Boolean(PASSWORD_HASH && SESSION_SECRET);
const COOKIE_SECURE = process.env.ROLLCALL_COOKIE_SECURE === 'true';
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;
const loginAttempts = new Map();

// Mirrors server.js's VAULT_* — see the comment there. Kept in sync by hand
// since this file already duplicates the rest of server.js's auth model for
// the Bun runtime path (server.js's own createApp() is Express-only; `bun
// run start` uses this file, via server.js's require.main branch below).
const VAULT_PASSWORD_HASH = process.env.ROLLCALL_VAULT_PASSWORD_HASH || null;
const VAULT_CONFIGURED = Boolean(VAULT_PASSWORD_HASH && SESSION_SECRET);
const VAULT_SESSION_SECRET = SESSION_SECRET
  ? crypto.createHmac('sha256', SESSION_SECRET).update('rollcall-vault-session').digest('base64url')
  : null;
const vaultLoginAttempts = new Map();

function cookie(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const equal = part.indexOf('=');
    if (equal < 0 || part.slice(0, equal).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(equal + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function setCookie(headers, name, value, { httpOnly = false, maxAge } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'SameSite=Strict'];
  if (httpOnly) parts.push('HttpOnly');
  if (COOKIE_SECURE) parts.push('Secure');
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  headers.append('Set-Cookie', parts.join('; '));
}

function authMethod(request) {
  if (AUTH_TOKEN && request.headers.get('x-indexer-token') === AUTH_TOKEN) return 'token';
  if (AUTH_CONFIGURED && auth.verifySession(cookie(request, 'rollcall_session'), SESSION_SECRET))
    return 'session';
  return null;
}

function guarded(request) {
  if (!AUTH_TOKEN && !AUTH_CONFIGURED) return null;
  const method =
    authMethod(request) ||
    (AUTH_TOKEN && cookie(request, 'indexer_token') === AUTH_TOKEN ? 'token' : null);
  if (!method) return json({ error: 'unauthorized' }, 401);
  if (method === 'session' && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    const supplied = request.headers.get('x-rollcall-csrf');
    const expected = cookie(request, 'rollcall_csrf');
    const a = Buffer.from(supplied || '');
    const b = Buffer.from(expected || '');
    if (!supplied || !expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return json({ error: 'csrf validation failed' }, 403);
    }
  }
  return null;
}

async function health() {
  const checks = { server: true };
  if (MEDIA_DIR) {
    try {
      fs.accessSync(MEDIA_DIR, fs.constants.R_OK);
      checks.mediaDir = true;
    } catch {
      checks.mediaDir = false;
    }
    const sidecar = await faceSidecar
      .health()
      .catch((error) => ({ ok: false, error: error.message }));
    checks.sidecar = sidecar.ok === true;
    if (!checks.sidecar && sidecar.error) checks.sidecarError = sidecar.error;
  }
  const ok = checks.server && checks.mediaDir !== false && checks.sidecar !== false;
  return json({ ok, checks }, ok ? 200 : 503);
}

async function login(request, server) {
  if (!AUTH_CONFIGURED) return json({ error: 'browser authentication is not configured' }, 404);
  const key = server.requestIP(request)?.address || 'unknown';
  const now = Date.now();
  let attempt = loginAttempts.get(key);
  if (!attempt || now - attempt.startedAt >= LOGIN_WINDOW_MS) {
    attempt = { startedAt: now, count: 0 };
    loginAttempts.set(key, attempt);
  }
  if (attempt.count >= LOGIN_MAX_ATTEMPTS) {
    return json({ error: 'too many login attempts' }, 429, {
      'Retry-After': String(Math.ceil((LOGIN_WINDOW_MS - (now - attempt.startedAt)) / 1000)),
    });
  }
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const password = parsed.body?.password;
  if (
    typeof password !== 'string' ||
    password.length < 1 ||
    password.length > 1024 ||
    !auth.verifyPassword(password, PASSWORD_HASH)
  ) {
    attempt.count++;
    return json({ error: 'invalid credentials' }, 401);
  }
  loginAttempts.delete(key);
  const headers = new Headers();
  setCookie(headers, 'rollcall_session', auth.signSession(SESSION_SECRET), { httpOnly: true });
  setCookie(headers, 'rollcall_csrf', crypto.randomBytes(32).toString('base64url'));
  return json({ authenticated: true }, 200, headers);
}

function logout() {
  const headers = new Headers();
  setCookie(headers, 'rollcall_session', '', { httpOnly: true, maxAge: 0 });
  setCookie(headers, 'rollcall_csrf', '', { maxAge: 0 });
  return json({ authenticated: false }, 200, headers);
}

function vaultAuthMethod(request) {
  return VAULT_CONFIGURED &&
    auth.verifySession(cookie(request, 'rollcall_vault_session'), VAULT_SESSION_SECRET)
    ? 'session'
    : null;
}

async function vaultUnlock(request, server) {
  if (!VAULT_CONFIGURED) return json({ error: 'vault lock is not configured' }, 404);
  const key = server.requestIP(request)?.address || 'unknown';
  const now = Date.now();
  let attempt = vaultLoginAttempts.get(key);
  if (!attempt || now - attempt.startedAt >= LOGIN_WINDOW_MS) {
    attempt = { startedAt: now, count: 0 };
    vaultLoginAttempts.set(key, attempt);
  }
  if (attempt.count >= LOGIN_MAX_ATTEMPTS) {
    return json({ error: 'too many login attempts' }, 429, {
      'Retry-After': String(Math.ceil((LOGIN_WINDOW_MS - (now - attempt.startedAt)) / 1000)),
    });
  }
  const parsed = await readJson(request);
  if (parsed.error) return parsed.error;
  const password = parsed.body?.password;
  if (
    typeof password !== 'string' ||
    password.length < 1 ||
    password.length > 1024 ||
    !auth.verifyPassword(password, VAULT_PASSWORD_HASH)
  ) {
    attempt.count++;
    return json({ error: 'invalid credentials' }, 401);
  }
  vaultLoginAttempts.delete(key);
  const headers = new Headers();
  setCookie(headers, 'rollcall_vault_session', auth.signSession(VAULT_SESSION_SECRET), {
    httpOnly: true,
  });
  return json({ unlocked: true }, 200, headers);
}

function vaultLock() {
  const headers = new Headers();
  setCookie(headers, 'rollcall_vault_session', '', { httpOnly: true, maxAge: 0 });
  return json({ unlocked: false }, 200, headers);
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
        const vaultItem = VAULT_CONFIGURED ? vaultStore.findByRel(vaultStore.relFromUrl(pathname) || '') : null;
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
