'use strict';

// Standalone HTTP server for this package — meant to run on a Tailscale node
// and be hit directly by clients like clipboard-vault-android, with no
// WhatsApp/MessageForge hop in between. Serves the TikTok resolver routes,
// and (when ROLLCALL_MEDIA_DIR is set) the face-indexing API plus a small
// built-in persons management UI at "/".
//
// Host apps that already have their own media scanner should keep embedding
// createFaceRoutes() themselves via index.js instead of running this server.

const path = require('path');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');
const { createFaceRoutes } = require('./lib/faceRoutes');
const faceIndexer = require('./lib/faceIndexer');
const { getServerHealth } = require('./lib/serverHealth');
const mediaMeta = require('./lib/mediaMeta');
const { createHttpAuth } = require('./lib/httpAuth');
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

const httpAuth = createHttpAuth();
const AUTH_TOKEN = httpAuth.token;
const AUTH_CONFIGURED = httpAuth.configured;
const VAULT_CONFIGURED = httpAuth.vaultConfigured;
const VAULT_SESSION_SECRET = httpAuth.vaultSecret;
const requestHeaders = (req) => ({ get: (name) => req.get(name) });
function authMethod(req) {
  return httpAuth.authenticate(requestHeaders(req));
}
function vaultAuthMethod(req) {
  return httpAuth.vaultAuthenticate(requestHeaders(req));
}
function requireAuth(req, res, next) {
  if (!AUTH_TOKEN && !AUTH_CONFIGURED) return next();
  req.authMethod = httpAuth.authenticate(requestHeaders(req), true);
  if (req.authMethod) return next();
  res.status(401).json({ error: 'unauthorized' });
}
function requireCsrf(req, res, next) {
  if (httpAuth.csrfValid(requestHeaders(req), req.method, req.authMethod)) return next();
  res.status(403).json({ error: 'csrf validation failed' });
}
function sendAuthResult(res, result) {
  for (const cookie of result.cookies || []) res.append('Set-Cookie', cookie);
  for (const [name, value] of Object.entries(result.headers || {})) res.set(name, value);
  res.status(result.status).json(result.body);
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
    const health = await getServerHealth(ROLLCALL_MEDIA_DIR);
    res.status(health.ok ? 200 : 503).json(health);
  });

  app.get('/api/auth/status', (req, res) => {
    res.json({ configured: AUTH_CONFIGURED, authenticated: Boolean(authMethod(req)) });
  });

  app.post('/api/auth/login', (req, res) => {
    sendAuthResult(res, httpAuth.login(req.body?.password, req.ip));
  });
  app.post('/api/auth/logout', requireAuth, requireCsrf, (req, res) => {
    sendAuthResult(res, httpAuth.logout());
  });
  app.get('/api/vault/status', requireAuth, (req, res) => {
    res.json({ configured: VAULT_CONFIGURED, unlocked: Boolean(vaultAuthMethod(req)) });
  });
  app.post('/api/vault/unlock', requireAuth, requireCsrf, (req, res) => {
    sendAuthResult(res, httpAuth.login(req.body?.password, req.ip, true));
  });
  app.post('/api/vault/lock', requireAuth, requireCsrf, (req, res) => {
    sendAuthResult(res, httpAuth.logout(true));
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
