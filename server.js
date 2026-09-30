'use strict';

// Standalone HTTP server for this package — meant to run on a Tailscale node
// and be hit directly by clients like clipboard-vault-android, with no
// WhatsApp/MessageForge hop in between. Serves the TikTok resolver routes,
// and (when ROLLCALL_MEDIA_DIR is set) the face-indexing API plus a small
// built-in persons management UI at "/".
//
// Host apps that already have their own media scanner should keep embedding
// createFaceRoutes() themselves via index.js instead of running this server.

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');
const { createFaceRoutes } = require('./lib/faceRoutes');
const faceIndexer = require('./lib/faceIndexer');
const faceSidecar = require('./lib/faceSidecarClient');
const mediaMeta = require('./lib/mediaMeta');
const auth = require('./lib/auth');
const vaultStore = require('./lib/vaultStore');
const { scanMediaDir, MEDIA_EXTS } = require('./lib/mediaScanner');
const logger = require('./lib/logger');

const PORT = Number(process.env.PORT || 8012);
const ROLLCALL_MEDIA_DIR = process.env.ROLLCALL_MEDIA_DIR || null;

// Defaults to loopback-only so a bare `bun run start` never accidentally exposes
// an unauthenticated API on the LAN/internet. Set HOST to a Tailscale
// address (or 0.0.0.0) to actually serve clients like clipboard-vault-android
// — that requires token or browser-password auth too (enforced below), since
// Tailscale's network ACLs alone aren't this process's only line of defense.
const HOST = process.env.HOST || '127.0.0.1';
const isLoopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(HOST);

// Shared-secret auth for exposure beyond localhost.
const AUTH_TOKEN = process.env.INDEXER_AUTH_TOKEN || null;
const AUTH_PASSWORD_HASH = process.env.ROLLCALL_AUTH_PASSWORD_HASH || null;
const SESSION_SECRET = process.env.ROLLCALL_SESSION_SECRET || null;
const AUTH_CONFIGURED = Boolean(AUTH_PASSWORD_HASH && SESSION_SECRET);
const COOKIE_SECURE = process.env.ROLLCALL_COOKIE_SECURE === 'true';
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;
const loginAttempts = new Map();

// A second, independent password gate scoped to vault items only — the main
// session above proves "this browser may use the app at all"; this proves
// "this browser may see vaulted media right now", and can be re-locked
// without signing out of the app entirely. VAULT_SESSION_SECRET is derived
// from SESSION_SECRET with domain separation (HMAC, not reuse) so a stolen
// rollcall_session cookie can't just be replayed as rollcall_vault_session —
// the two tokens are otherwise identically shaped (auth.signSession/
// verifySession don't encode their own purpose).
const VAULT_PASSWORD_HASH = process.env.ROLLCALL_VAULT_PASSWORD_HASH || null;
const VAULT_CONFIGURED = Boolean(VAULT_PASSWORD_HASH && SESSION_SECRET);
const VAULT_SESSION_SECRET = SESSION_SECRET
  ? crypto.createHmac('sha256', SESSION_SECRET).update('rollcall-vault-session').digest('base64url')
  : null;
const vaultLoginAttempts = new Map();

// Minimal manual parse — avoids pulling in a cookie-parser dependency for
// one exact-match lookup.
function getCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function setCookie(res, name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'SameSite=Strict'];
  if (options.httpOnly) parts.push('HttpOnly');
  if (COOKIE_SECURE) parts.push('Secure');
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
  res.append('Set-Cookie', parts.join('; '));
}

function clearCookie(res, name, httpOnly = false) {
  setCookie(res, name, '', { httpOnly, maxAge: 0 });
}

function authMethod(req) {
  if (AUTH_TOKEN && req.get('x-indexer-token') === AUTH_TOKEN) return 'token';
  if (AUTH_CONFIGURED && auth.verifySession(getCookie(req, 'rollcall_session'), SESSION_SECRET)) {
    return 'session';
  }
  return null;
}

function requireAuth(req, res, next) {
  if (!AUTH_TOKEN && !AUTH_CONFIGURED) return next();
  const method = authMethod(req);
  if (method) {
    req.authMethod = method;
    return next();
  }
  // Plain <img>/<video src> requests can't carry a custom header — the UI
  // (public/common.js) authenticates them with the HttpOnly session cookie.
  // Legacy token-authenticated browsers still use the token cookie below.
  if (AUTH_TOKEN && getCookie(req, 'indexer_token') === AUTH_TOKEN) {
    req.authMethod = 'token';
    return next();
  }
  res.status(401).json({ error: 'unauthorized' });
}

function requireCsrf(req, res, next) {
  if (req.authMethod !== 'session' || ['GET', 'HEAD', 'OPTIONS'].includes(req.method))
    return next();
  const supplied = req.get('x-rollcall-csrf');
  const expected = getCookie(req, 'rollcall_csrf');
  const suppliedBuffer = Buffer.from(supplied || '');
  const expectedBuffer = Buffer.from(expected || '');
  if (
    !supplied ||
    !expected ||
    suppliedBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)
  ) {
    return res.status(403).json({ error: 'csrf validation failed' });
  }
  next();
}

function makeLoginRateLimit(attempts) {
  return function loginRateLimit(req, res, next) {
    const now = Date.now();
    const key = req.ip || 'unknown';
    const current = attempts.get(key);
    if (!current || now - current.startedAt >= LOGIN_WINDOW_MS) {
      attempts.set(key, { startedAt: now, count: 0 });
      return next();
    }
    if (current.count >= LOGIN_MAX_ATTEMPTS) {
      res.set(
        'Retry-After',
        String(Math.ceil((LOGIN_WINDOW_MS - (now - current.startedAt)) / 1000)),
      );
      return res.status(429).json({ error: 'too many login attempts' });
    }
    next();
  };
}

function recordLoginFailure(attempts, req) {
  const key = req.ip || 'unknown';
  const current = attempts.get(key) || { startedAt: Date.now(), count: 0 };
  current.count++;
  attempts.set(key, current);
}

const loginRateLimit = makeLoginRateLimit(loginAttempts);
const vaultLoginRateLimit = makeLoginRateLimit(vaultLoginAttempts);

function vaultAuthMethod(req) {
  if (VAULT_CONFIGURED && auth.verifySession(getCookie(req, 'rollcall_vault_session'), VAULT_SESSION_SECRET)) {
    return 'session';
  }
  return null;
}

// /media-files serves every media file, vaulted or not, by the same static
// mount — this is the one place that can gate the raw bytes themselves, not
// just the API's listing of them. Without it, a vaulted file's URL (from a
// cached thumbnail, browser history, or a shared link) would keep working
// even while the vault is locked, making the rest of this gate cosmetic.
function requireVaultFileAuth(req, res, next) {
  if (!VAULT_CONFIGURED) return next();
  const item = vaultStore.findByRel(vaultStore.relFromUrl(`/media-files${req.path}`) || '');
  if (!item || vaultAuthMethod(req)) return next();
  res.status(403).json({ error: 'vault locked' });
}

// faceIndexer.buildIndex() no-ops if a run is already in progress (e.g. the
// UI's "Scan & index" button), silently dropping whatever files a
// concurrent download tried to index — nothing else would ever retry them.
// This queues instead: onDownloaded pushes files here, and the queue drains
// (waiting out any in-progress run) rather than firing a call that gets
// thrown away.
const MAX_INDEX_BATCH_RETRIES = 3;
const INDEX_RETRY_DELAY_MS = 5000;

let pendingIndexFiles = [];
let draining = false;

function queueForIndexing(files) {
  pendingIndexFiles.push(...files);
  if (!draining) drainIndexQueue();
}

function tiktokRouteOptions() {
  return {
    downloadDir: ROLLCALL_MEDIA_DIR,
    onDownloaded: ROLLCALL_MEDIA_DIR ? queueForIndexing : undefined,
    getPersons: faceIndexer.getPersons,
  };
}

function faceRouteOptions() {
  return {
    mediaDataDir: ROLLCALL_MEDIA_DIR,
    scanMediaDir,
    mediaExts: MEDIA_EXTS,
    facesDir: faceIndexer.FACES_DIR,
    mediaThumbsDir: mediaMeta.THUMBS_DIR,
    facesBuildIndex: faceIndexer.buildIndex,
    facesStatus: faceIndexer.getStatus,
    getPersons: faceIndexer.getPersons,
    getFaceCoverage: faceIndexer.getFaceCoverage,
    getDuplicatePersonSuggestions: faceIndexer.getDuplicatePersonSuggestions,
    dismissDuplicatePersonSuggestion: faceIndexer.dismissDuplicatePersonSuggestion,
    renamePerson: faceIndexer.renamePerson,
    mergePerson: faceIndexer.mergePerson,
    deletePerson: faceIndexer.deletePerson,
    getPersonWithFaces: faceIndexer.getPersonWithFaces,
    rejectFace: faceIndexer.rejectFace,
    reassignFace: faceIndexer.reassignFace,
    unpinFace: faceIndexer.unpinFace,
    setFaceCover: faceIndexer.setFaceCover,
    deleteMediaFile: faceIndexer.deleteMediaFile,
    deleteMediaFiles: faceIndexer.deleteMediaFiles,
    linkPersonJid: faceIndexer.linkPersonJid,
    getFavorites: faceIndexer.getFavorites,
    toggleFavorite: faceIndexer.toggleFavorite,
    isFavorite: faceIndexer.isFavorite,
    getFavoriteMedia: faceIndexer.getFavoriteMedia,
    toggleFavoritePerson: faceIndexer.toggleFavoritePerson,
    getSavedCollections: faceIndexer.getSavedCollections,
    saveCollection: faceIndexer.saveCollection,
    deleteSavedCollection: faceIndexer.deleteSavedCollection,
    vaultConfigured: VAULT_CONFIGURED,
    vaultSessionSecret: VAULT_SESSION_SECRET,
  };
}

const SIDEBAR_COUNTS_CACHE_MS = 15_000;
let cachedSidebarCounts = null;

function getSidebarCounts() {
  if (cachedSidebarCounts && cachedSidebarCounts.expiresAt > Date.now()) {
    return cachedSidebarCounts.value;
  }
  const unknown = faceIndexer.getPersons().filter((person) => person.isUnidentified).length;
  const duplicateSuggestions = faceIndexer.getDuplicatePersonSuggestions().suggestions || [];
  const value = { unknown, review: unknown + duplicateSuggestions.length };
  cachedSidebarCounts = { value, expiresAt: Date.now() + SIDEBAR_COUNTS_CACHE_MS };
  return value;
}

// faceIndexer.buildIndex() catches its own errors internally (sidecar
// unreachable, detect/cluster failures) and resolves rather than rejecting —
// so treating a resolved call as "done, move on" silently drops the batch on
// any transient failure with nothing left to retry it. It reports the
// outcome in its return value instead, which is what this retries on.
//
// Deliberately NOT keyed off status.error: buildIndex() also sets that for a
// file it permanently wrote off (a corrupt image it will never be able to
// decode), which is a *successful* run — retrying it three times and logging
// "giving up" would be pure noise. Only outcome.retryable means retry.
async function drainIndexQueue() {
  draining = true;
  try {
    while (pendingIndexFiles.length) {
      if (faceIndexer.getStatus().running) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }

      const batch = pendingIndexFiles;
      pendingIndexFiles = [];

      let lastError = null;
      let busy = false;
      for (let attempt = 1; attempt <= MAX_INDEX_BATCH_RETRIES; attempt++) {
        let outcome;
        try {
          outcome = await faceIndexer.buildIndex(batch);
        } catch (err) {
          lastError = err.message;
          break; // unexpected throw, not the usual internal-catch path
        }

        // A scan started between the running check above and this
        // call. Nothing was attempted, so this must not burn a retry
        // — put the batch back and let the loop wait it out.
        if (outcome?.busy) {
          pendingIndexFiles.unshift(...batch);
          busy = true;
          lastError = null;
          break;
        }

        if (!outcome || (outcome.ok && !outcome.retryable)) {
          lastError = null;
          break;
        }
        lastError = outcome.error || 'transient detection failure';
        if (attempt < MAX_INDEX_BATCH_RETRIES) {
          logger.warn(
            `indexing ${batch.length} file(s) failed (${lastError}), ` +
              `retry ${attempt}/${MAX_INDEX_BATCH_RETRIES - 1} in ${INDEX_RETRY_DELAY_MS}ms`,
          );
          await new Promise((resolve) => setTimeout(resolve, INDEX_RETRY_DELAY_MS));
        }
      }
      if (busy) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      if (lastError) {
        logger.error(
          `giving up on indexing ${batch.length} file(s) after ` +
            `${MAX_INDEX_BATCH_RETRIES} attempts: ${lastError}`,
        );
      }
    }
  } finally {
    draining = false;
  }
}

function createApp() {
  const express = require('express');
  const app = express();

  // Request logging middleware — logs method, URL, status, and response time.
  // Placed before express.json() so malformed JSON requests are also logged.
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const duration = Number(process.hrtime.bigint() - start) / 1e6;
      logger.info(`${req.method} ${req.originalUrl} ${res.statusCode} ${duration}ms`);
    });
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  // Reports whether this process can actually do its job, not just that
  // Express is up — a bare `{ok:true}` here would've hidden the sidecar
  // being down (the "whats up with sidecar" incident) behind a green check.
  app.get('/health', async (req, res) => {
    const checks = { server: true };

    if (ROLLCALL_MEDIA_DIR) {
      try {
        fs.accessSync(ROLLCALL_MEDIA_DIR, fs.constants.R_OK);
        checks.mediaDir = true;
      } catch {
        checks.mediaDir = false;
      }

      const sidecarHealth = await faceSidecar.health().catch((err) => ({
        ok: false,
        error: err.message,
      }));
      checks.sidecar = sidecarHealth.ok === true;
      if (!checks.sidecar && sidecarHealth.error) checks.sidecarError = sidecarHealth.error;
    }

    const ok = checks.server && checks.mediaDir !== false && checks.sidecar !== false;
    res.status(ok ? 200 : 503).json({ ok, checks });
  });

  app.get('/api/auth/status', (req, res) => {
    res.json({ configured: AUTH_CONFIGURED, authenticated: Boolean(authMethod(req)) });
  });

  app.post('/api/auth/login', loginRateLimit, async (req, res) => {
    if (!AUTH_CONFIGURED)
      return res.status(404).json({ error: 'browser authentication is not configured' });
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length < 1 || password.length > 1024) {
      recordLoginFailure(loginAttempts, req);
      return res.status(401).json({ error: 'invalid credentials' });
    }
    const valid = auth.verifyPassword(password, AUTH_PASSWORD_HASH);
    if (!valid) {
      recordLoginFailure(loginAttempts, req);
      return res.status(401).json({ error: 'invalid credentials' });
    }
    loginAttempts.delete(req.ip || 'unknown');
    setCookie(res, 'rollcall_session', auth.signSession(SESSION_SECRET), { httpOnly: true });
    setCookie(res, 'rollcall_csrf', crypto.randomBytes(32).toString('base64url'));
    res.json({ authenticated: true });
  });

  app.post('/api/auth/logout', requireAuth, requireCsrf, (req, res) => {
    clearCookie(res, 'rollcall_session', true);
    clearCookie(res, 'rollcall_csrf');
    res.json({ authenticated: false });
  });

  app.get('/api/vault/status', requireAuth, (req, res) => {
    res.json({ configured: VAULT_CONFIGURED, unlocked: Boolean(vaultAuthMethod(req)) });
  });

  app.post(
    '/api/vault/unlock',
    requireAuth,
    requireCsrf,
    vaultLoginRateLimit,
    async (req, res) => {
      if (!VAULT_CONFIGURED)
        return res.status(404).json({ error: 'vault lock is not configured' });
      const password = req.body?.password;
      if (typeof password !== 'string' || password.length < 1 || password.length > 1024) {
        recordLoginFailure(vaultLoginAttempts, req);
        return res.status(401).json({ error: 'invalid credentials' });
      }
      const valid = auth.verifyPassword(password, VAULT_PASSWORD_HASH);
      if (!valid) {
        recordLoginFailure(vaultLoginAttempts, req);
        return res.status(401).json({ error: 'invalid credentials' });
      }
      vaultLoginAttempts.delete(req.ip || 'unknown');
      setCookie(res, 'rollcall_vault_session', auth.signSession(VAULT_SESSION_SECRET), {
        httpOnly: true,
      });
      res.json({ unlocked: true });
    },
  );

  app.post('/api/vault/lock', requireAuth, requireCsrf, (req, res) => {
    clearCookie(res, 'rollcall_vault_session', true);
    res.json({ unlocked: false });
  });

  app.use('/tiktok', requireAuth, requireCsrf, createTiktokRoutes(tiktokRouteOptions()));

  if (ROLLCALL_MEDIA_DIR) {
    // Static UI shell is unauthenticated (it's just HTML/CSS/JS, and a
    // plain browser navigation can't attach a custom header anyway) —
    // the API calls it makes are what's gated below.
    app.use(express.static(path.join(__dirname, 'public')));

    // The sidebar only needs aggregate queue sizes. Keep this count-only
    // endpoint public so the standalone person page can render its badges;
    // person records and duplicate suggestions remain behind authentication.
    app.get('/api/sidebar-counts', (req, res) => {
      try {
        res.json(getSidebarCounts());
      } catch {
        res.status(500).json({ error: 'internal server error' });
      }
    });

    // faceIndexer.js bakes person face-crop URLs in as "/api/media/face/..."
    // (MessageForge's historical mount point) — mount here to match rather
    // than touch that hardcoded path.
    app.use('/api/media', requireAuth, requireCsrf, createFaceRoutes(faceRouteOptions()));
    app.use('/media-files', requireAuth, requireVaultFileAuth, express.static(ROLLCALL_MEDIA_DIR));
  }

  return app;
}

module.exports = { createApp, faceRouteOptions, tiktokRouteOptions, getSidebarCounts };

if (require.main === module) {
  if (typeof Bun !== 'undefined') {
    require('./bun-server').start();
  } else {
    if (!isLoopbackHost && !AUTH_TOKEN && !AUTH_CONFIGURED) {
      logger.error(
        `Refusing to bind to ${HOST} (non-loopback) without browser or token auth configured. ` +
          'Set INDEXER_AUTH_TOKEN or ROLLCALL_AUTH_PASSWORD_HASH plus ROLLCALL_SESSION_SECRET, or unset HOST to bind to 127.0.0.1 only.',
      );
      process.exit(1);
    }

    const app = createApp();
    app.listen(PORT, HOST, () => {
      logger.info(`Rollcall standalone server listening on ${HOST}:${PORT}`);
      if (!AUTH_TOKEN && !AUTH_CONFIGURED) {
        logger.warn('No browser or token auth configured — routes are unauthenticated.');
      }
      if (!ROLLCALL_MEDIA_DIR) {
        logger.warn('ROLLCALL_MEDIA_DIR not set — face-indexing API and UI are disabled.');
      }
    });
  }
}
