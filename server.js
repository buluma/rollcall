'use strict';

// Standalone HTTP server for this package's TikTok routes — meant to run on
// a Tailscale node and be hit directly by clients like clipboard-vault-android,
// with no WhatsApp/MessageForge hop in between.
//
// Face-indexing routes are NOT mounted here: they need a host-supplied media
// dir + scanner (see README "Usage"), so host apps keep embedding
// createFaceRoutes() themselves via index.js. This entrypoint only serves
// the self-contained TikTok resolver.

const express = require('express');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');

const PORT = Number(process.env.PORT || 8012);

// Optional shared-secret auth for exposure beyond localhost (e.g. over
// Tailscale). Unset by default — Tailscale's own network ACLs are the
// primary boundary; set INDEXER_AUTH_TOKEN to require an extra header.
const AUTH_TOKEN = process.env.INDEXER_AUTH_TOKEN || null;

function requireAuth(req, res, next) {
    if (!AUTH_TOKEN) return next();
    if (req.get('x-indexer-token') === AUTH_TOKEN) return next();
    res.status(401).json({ error: 'unauthorized' });
}

function createApp() {
    const app = express();
    app.use(express.json());

    app.get('/health', (req, res) => res.json({ ok: true }));
    app.use('/tiktok', requireAuth, createTiktokRoutes());

    return app;
}

if (require.main === module) {
    const app = createApp();
    app.listen(PORT, () => {
        console.log(`face-people-indexer standalone server listening on :${PORT}`);
        if (!AUTH_TOKEN) {
            console.warn('INDEXER_AUTH_TOKEN not set — /tiktok routes are unauthenticated.');
        }
    });
}

module.exports = { createApp };
