'use strict';

const express = require('express');
const tiktokClient = require('./tiktokClient');
const tiktokScraper = require('./tiktokProfileScraper');
const tiktokDownload = require('./tiktokDownload');

/**
 * TikTok routes: resolve a share URL to a playable (watermark-free) video
 * URL, look up a profile's public stats, or (when `downloadDir` is given)
 * download the resolved video/photos server-side into that directory —
 * /resolve and /profile stay storage-free either way.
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
