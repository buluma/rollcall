'use strict';

const express = require('express');
const tiktokClient = require('./tiktokClient');
const tiktokScraper = require('./tiktokProfileScraper');
const tiktokDownload = require('./tiktokDownload');
const mediaMeta = require('./mediaMeta');

// Paced, not parallel — resolveVideo() scrapes TikTok directly, and
// refreshing a whole library's worth of files back-to-back risks getting
// rate-limited or blocked. One request every REFRESH_DELAY_MS instead.
const REFRESH_DELAY_MS = 1500;
const REFRESH_DEFAULT_LIMIT = 15;
const REFRESH_MAX_LIMIT = 50;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * TikTok routes: resolve a share URL to a playable (watermark-free) video
 * URL, look up a profile's public stats, batch-refresh stats/captions for
 * already-downloaded files, or (when `downloadDir` is given) download the
 * resolved video/photos server-side into that directory — /resolve,
 * /refresh-meta and /profile stay storage-free either way.
 *
 * @param {object} [options]
 * @param {string} [options.downloadDir] - directory /download saves into.
 *   Omit to disable /download (503s instead).
 * @param {(files: {url: string, type: string}[]) => void} [options.onDownloaded]
 *   - fire-and-forget hook called with the newly saved files, e.g. to kick
 *   off face-indexing. Errors inside it are the caller's problem, not ours.
 */
function createTiktokRoutes({ downloadDir, onDownloaded } = {}) {
    const router = express.Router();

    router.post('/resolve', async (req, res) => {
        const rawUrl = req.body?.url;
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
            return res.status(400).json({ ok: false, error: 'url required' });
        }
        const url = rawUrl.trim();

        const quality = req.body?.quality === 'hd' ? 'hd' : undefined;
        const result = await tiktokClient.resolveVideo(url, quality);
        if (!result.ok) return res.status(502).json(result);
        res.json(result);
    });

    router.post('/download', async (req, res) => {
        if (!downloadDir) {
            return res
                .status(503)
                .json({ ok: false, error: 'download_disabled: FACE_MEDIA_DIR not set' });
        }
        const rawUrl = req.body?.url;
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
            return res.status(400).json({ ok: false, error: 'url required' });
        }
        const url = rawUrl.trim();
        const quality = req.body?.quality === 'hd' ? 'hd' : undefined;

        let result;
        try {
            result = await tiktokDownload.downloadMedia(url, downloadDir, { quality });
        } catch (err) {
            return res.status(500).json({ ok: false, error: `storage_error: ${err.message}` });
        }
        if (!result.ok) return res.status(502).json(result);
        if (onDownloaded) {
            try {
                onDownloaded(result.files);
            } catch {
                // indexing hook failures don't affect the download result
            }
        }
        res.json(result);
    });

    // Batch-refreshes stats/captions for previously-downloaded files —
    // meant to be hit periodically (external cron), not from the UI, so
    // it just runs to completion and reports what happened rather than
    // streaming progress. See lib/mediaMeta.js's getRefreshCandidates and
    // lib/tiktokDownload.js's refreshMeta for the actual logic.
    //
    // refreshInProgress guards against two overlapping runs (an overlapping
    // cron interval, or a manual hit landing mid-run) picking the same
    // oldest-metaFetchedAt candidates — getRefreshCandidates() doesn't
    // reserve what it returns, so without this a second run would re-fetch
    // the same files and double the request rate against TikTok, defeating
    // the whole point of REFRESH_DELAY_MS.
    let refreshInProgress = false;
    router.post('/refresh-meta', async (req, res) => {
        if (refreshInProgress) {
            return res.status(409).json({ ok: false, error: 'refresh_already_in_progress' });
        }
        refreshInProgress = true;
        try {
            const parsedLimit = Number.parseInt(req.body?.limit, 10);
            const limit = Math.min(
                REFRESH_MAX_LIMIT,
                Math.max(1, Number.isNaN(parsedLimit) ? REFRESH_DEFAULT_LIMIT : parsedLimit),
            );
            const candidates = mediaMeta.getRefreshCandidates(limit);
            const results = [];
            for (let i = 0; i < candidates.length; i++) {
                const { relPath, sourceUrl } = candidates[i];
                results.push(await tiktokDownload.refreshMeta(relPath, sourceUrl));
                if (i < candidates.length - 1) await sleep(REFRESH_DELAY_MS);
            }
            res.json({
                ok: true,
                processed: results.length,
                refreshed: results.filter((r) => r.ok).length,
                failed: results.filter((r) => !r.ok),
            });
        } finally {
            refreshInProgress = false;
        }
    });

    router.get('/profile/:username', async (req, res) => {
        const result = await tiktokScraper.getProfileWithPosts(req.params.username);
        if (!result.ok) {
            const status = result.error === 'user_not_found' ? 404 : 502;
            return res.status(status).json(result);
        }
        res.json(result);
    });

    return router;
}

module.exports = {
    createTiktokRoutes,
};
