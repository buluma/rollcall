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
        const url = (req.body?.url || '').trim();
        if (!url) return res.status(400).json({ ok: false, error: 'url required' });

        const quality = req.body?.quality === 'hd' ? 'hd' : undefined;
        const result = await tiktokClient.resolveVideo(url, quality);
        if (!result.ok) return res.status(502).json(result);
        res.json(result);
    });

    router.get('/profile/:username', async (req, res) => {
        const result = await tiktokScraper.getProfileWithPosts(req.params.username);
        if (!result.ok) return res.status(404).json(result);
        res.json(result);
    });

    return router;
}

module.exports = {
    createTiktokRoutes,
};
