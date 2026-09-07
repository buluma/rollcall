'use strict';

// Minimal media-dir scanner for the standalone server (server.js). Host apps
// that embed createFaceRoutes() directly typically already have their own
// media scanner (MessageForge's lib/mediaRoutes.js, for example) and pass it
// in instead of this one.

const fs = require('fs');
const path = require('path');

const MEDIA_EXTS = new Map([
    ['.mp4', 'video'],
    ['.webm', 'video'],
    ['.mkv', 'video'],
    ['.mov', 'video'],
    ['.jpg', 'image'],
    ['.jpeg', 'image'],
    ['.png', 'image'],
    ['.webp', 'image'],
    ['.gif', 'image'],
]);

function scanMediaDir(dir, baseDir, results) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name.startsWith('.')) continue;
            scanMediaDir(full, baseDir, results);
        } else if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            const kind = MEDIA_EXTS.get(ext);
            if (!kind) continue;
            const rel = path.relative(baseDir, full).replace(/\\/g, '/');
            const encodedRel = rel.split('/').map(encodeURIComponent).join('/');
            results.push({ url: `/media-files/${encodedRel}`, type: kind });
        }
    }
}

module.exports = {
    MEDIA_EXTS,
    scanMediaDir,
};
