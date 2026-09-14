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
const path = require('path');
const express = require('express');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');
const { createFaceRoutes } = require('./lib/faceRoutes');
const faceIndexer = require('./lib/faceIndexer');
const faceSidecar = require('./lib/faceSidecarClient');
const mediaMeta = require('./lib/mediaMeta');
const { scanMediaDir, MEDIA_EXTS } = require('./lib/mediaScanner');
const logger = require('./lib/logger');

const PORT = Number(process.env.PORT || 8012);
const ROLLCALL_MEDIA_DIR = process.env.ROLLCALL_MEDIA_DIR || null;

// Defaults to loopback-only so a bare `bun run start` never accidentally exposes
// an unauthenticated API on the LAN/internet. Set HOST to a Tailscale
// address (or 0.0.0.0) to actually serve clients like clipboard-vault-android
// — that requires INDEXER_AUTH_TOKEN too (enforced below), since Tailscale's
// network ACLs alone aren't this process's only line of defense.
const HOST = process.env.HOST || '127.0.0.1';
const isLoopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(HOST);

// Shared-secret auth for exposure beyond localhost.
const AUTH_TOKEN = process.env.INDEXER_AUTH_TOKEN || null;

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

function requireAuth(req, res, next) {
    if (!AUTH_TOKEN) return next();
    if (req.get('x-indexer-token') === AUTH_TOKEN) return next();
    // Plain <img>/<video src> requests can't carry a custom header — the UI
    // (public/app.js) mirrors the token into a same-origin cookie for them.
    if (getCookie(req, 'indexer_token') === AUTH_TOKEN) return next();
    res.status(401).json({ error: 'unauthorized' });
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

    app.use(express.json());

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
    app.use(
        '/tiktok',
        requireAuth,
        createTiktokRoutes({
            downloadDir: ROLLCALL_MEDIA_DIR,
            // Auto-index whatever a manual download just saved, same as the
            // UI's "Scan & index" button — fire-and-forget from the route's
            // perspective, queued (see queueForIndexing) so it isn't lost if
            // a scan is already running.
            onDownloaded: ROLLCALL_MEDIA_DIR ? queueForIndexing : undefined,
            // Powers GET /following's inLibrary/personId cross-reference and
            // POST /download-favorites' favorited-persons lookup.
            getPersons: faceIndexer.getPersons,
        }),
    );

    if (ROLLCALL_MEDIA_DIR) {
        // Static UI shell is unauthenticated (it's just HTML/CSS/JS, and a
        // plain browser navigation can't attach a custom header anyway) —
        // the API calls it makes are what's gated below.
        app.use(express.static(path.join(__dirname, 'public')));

        // faceIndexer.js bakes person face-crop URLs in as "/api/media/face/..."
        // (MessageForge's historical mount point) — mount here to match rather
        // than touch that hardcoded path.
        app.use(
            '/api/media',
            requireAuth,
            createFaceRoutes({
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
            }),
        );
        app.use('/media-files', requireAuth, express.static(ROLLCALL_MEDIA_DIR));
    }

    return app;
}

if (require.main === module) {
    if (!isLoopbackHost && !AUTH_TOKEN) {
        logger.error(
            `Refusing to bind to ${HOST} (non-loopback) without INDEXER_AUTH_TOKEN set. ` +
                'Set INDEXER_AUTH_TOKEN, or unset HOST to bind to 127.0.0.1 only.',
        );
        process.exit(1);
    }

    const app = createApp();
    app.listen(PORT, HOST, () => {
        logger.info(`Rollcall standalone server listening on ${HOST}:${PORT}`);
        if (!AUTH_TOKEN) {
            logger.warn('INDEXER_AUTH_TOKEN not set — routes are unauthenticated.');
        }
        if (!ROLLCALL_MEDIA_DIR) {
            logger.warn('ROLLCALL_MEDIA_DIR not set — face-indexing API and UI are disabled.');
        }
    });
}

module.exports = { createApp };
