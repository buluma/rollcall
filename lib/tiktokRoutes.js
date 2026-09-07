'use strict';

const express = require('express');
const tiktokClient = require('./tiktokClient');
const tiktokScraper = require('./tiktokProfileScraper');

/**
 * Stateless TikTok routes: resolve a share URL to a playable (watermark-free)
 * video URL, or look up a profile's public stats. Neither endpoint downloads
 * or stores anything server-side — callers fetch the resolved URL themselves.
 */
function createTiktokRoutes() {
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
