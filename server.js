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
const fs = require('fs');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');
const { createFaceRoutes } = require('./lib/faceRoutes');
const faceIndexer = require('./lib/faceIndexer');
const {
  createServerRoutes,
  serverMounts,
  authorizeRequest,
  authorizeMediaPath,
} = require('./lib/serverRoutes');
const { createPersistencePathGuard } = require('./lib/mediaPath');
const { DATA_DIR } = require('./lib/sqliteStore');
const { expressJson, sendResult } = require('./lib/httpTransport');
const mediaMeta = require('./lib/mediaMeta');
const vaultStore = require('./lib/vaultStore');
const vaultVisibility = require('./lib/vaultVisibility');
const { createHttpAuth } = require('./lib/httpAuth');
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
    vaultConfigured: VAULT_CONFIGURED,
    isVaultUnlocked: (req) =>
      vaultVisibility.isVaultUnlocked(req, {
        configured: VAULT_CONFIGURED,
        secret: VAULT_SESSION_SECRET,
      }),
    isMediaVaulted: (url) => vaultVisibility.isVaultedMediaUrl(ROLLCALL_MEDIA_DIR, url),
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
    getAllPersonFaceDetails: faceIndexer.getAllPersonFaceDetails,
    getFaceAssetSourceUrl: faceIndexer.getFaceAssetSourceUrl,
    setPersonQualityReviewed: faceIndexer.setPersonQualityReviewed,
    getFaceCoverage: faceIndexer.getFaceCoverage,
    reconcileLibrary: faceIndexer.reconcileLibrary,
    getOperationHistory: faceIndexer.getOperationHistory,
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
    updateSavedCollection: faceIndexer.updateSavedCollection,
    deleteSavedCollection: faceIndexer.deleteSavedCollection,
    onInboxReviewed: () => {
      cachedSidebarCounts = null;
    },
    vaultConfigured: VAULT_CONFIGURED,
    vaultSessionSecret: VAULT_SESSION_SECRET,
  };
}

const SIDEBAR_COUNTS_CACHE_MS = 15_000;
let cachedSidebarCounts = null;

function getSidebarCounts(req) {
  const vaultUnlocked = vaultVisibility.isVaultUnlocked(req, {
    configured: VAULT_CONFIGURED,
    secret: VAULT_SESSION_SECRET,
  });
  const cacheKey = vaultUnlocked ? 'unlocked' : 'locked';
  if (cachedSidebarCounts?.[cacheKey]?.expiresAt > Date.now()) {
    return cachedSidebarCounts[cacheKey].value;
  }
  const persons = faceIndexer
    .getPersons()
    .filter(
      (person) =>
        vaultUnlocked ||
        (person.mediaUrls || []).every(
          (url) => !vaultVisibility.isVaultedMediaUrl(ROLLCALL_MEDIA_DIR, url),
        ),
    );
  const unknownPersons = persons.filter((person) => person.isUnidentified);
  const unknown = unknownPersons.length;
  const qualityReview = unknownPersons.filter((person) => !person.qualityReviewedAt).length;
  const duplicatePersonIds = persons.map((person) => person.id);
  const duplicateSuggestions =
    faceIndexer.getDuplicatePersonSuggestions(
      vaultUnlocked ? undefined : { personIds: duplicatePersonIds },
    ).suggestions || [];
  const files = [];
  fs.accessSync(ROLLCALL_MEDIA_DIR, fs.constants.R_OK);
  scanMediaDir(ROLLCALL_MEDIA_DIR, ROLLCALL_MEDIA_DIR, files);
  // Public aggregate covers only unvaulted Library media; never reveal Vault counts.
  const inbox = vaultStore
    .decorate(files)
    .filter(
      (file) => !file.vaultId && file.provenance?.arrivedAt > 0 && !file.inboxReviewedAt,
    ).length;
  const value = { unknown, review: qualityReview + duplicateSuggestions.length, inbox };
  cachedSidebarCounts ||= {};
  cachedSidebarCounts[cacheKey] = {
    value,
    expiresAt: Date.now() + SIDEBAR_COUNTS_CACHE_MS,
  };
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
  const persistencePathGuard = createPersistencePathGuard(ROLLCALL_MEDIA_DIR, DATA_DIR);

  // Request logging middleware — logs method, URL, status, and response time.
  // Placed before JSON parsing so malformed requests are also logged.
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const duration = Number(process.hrtime.bigint() - start) / 1e6;
      logger.info(`${req.method} ${req.originalUrl} ${res.statusCode} ${duration}ms`);
    });
    next();
  });

  app.use(expressJson(express));
  app.use(
    createServerRoutes({
      routerFactory: () => express.Router(),
      auth: httpAuth,
      mediaDir: ROLLCALL_MEDIA_DIR,
      getSidebarCounts,
    }),
  );
  for (const mount of serverMounts(ROLLCALL_MEDIA_DIR, path.join(__dirname, 'public'))) {
    const handlers = [];
    if (mount.protected)
      handlers.push((req, res, next) => {
        const denied = authorizeRequest(httpAuth, requestHeaders(req), req.method, {
          csrf: mount.csrf !== false,
        });
        if (denied) return sendResult(res, denied);
        next();
      });
    handlers.push(
      mount.kind === 'tiktok'
        ? createTiktokRoutes(tiktokRouteOptions())
        : mount.kind === 'media'
          ? createFaceRoutes(faceRouteOptions())
          : mount.vault
            ? (req, res, next) => {
                if (!['GET', 'HEAD'].includes(req.method)) return next();
                const result = authorizeMediaPath(
                  httpAuth,
                  requestHeaders(req),
                  mount.root,
                  req.path,
                  persistencePathGuard,
                );
                if (result.denied) return sendResult(res, result.denied);
                return res.sendFile(result.target.absolute);
              }
            : express.static(mount.root),
    );
    app.use(mount.prefix, ...handlers);
  }
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    logger.error(`request failed: ${error.stack || error.message}`);
    return sendResult(res, { status: 500, body: { error: 'internal server error' } });
  });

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
