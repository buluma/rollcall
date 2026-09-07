'use strict';

// Resolves a TikTok share URL (via tiktokClient) and downloads the actual
// video/photo bytes into a media directory — unlike tiktokClient.js /
// tiktokRoutes.js's /resolve endpoint, which never touches disk, this is
// specifically for feeding the face-indexer's media library.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tiktokClient = require('./tiktokClient');
const { downloadToFile } = require('./resilientDownloader');

function newFilenameBase() {
    return `tiktok-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Resolve `url` and download the resulting video (or photo-post images)
 * into `mediaDir`. Returns file descriptors in the same shape
 * lib/mediaScanner.js emits ({ url: '/media-files/...', type }) so callers
 * can feed the result straight into faceIndexer.buildIndex().
 */
async function downloadMedia(url, mediaDir, options = {}) {
    const resolved = await tiktokClient.resolveVideo(url, options.quality);
    if (!resolved.ok) return { ok: false, error: resolved.error };

    fs.mkdirSync(mediaDir, { recursive: true });
    const base = newFilenameBase();

    if (resolved.isPhotoPost && resolved.images?.length) {
        const files = [];
        for (let i = 0; i < resolved.images.length; i++) {
            const filename = `${base}-${i + 1}.jpg`;
            const dest = path.join(mediaDir, filename);
            try {
                await downloadToFile([{ url: resolved.images[i] }], dest);
                files.push({ url: `/media-files/${encodeURIComponent(filename)}`, type: 'image' });
            } catch {
                // skip this one image, keep the rest of the post
            }
        }
        if (!files.length) return { ok: false, error: 'download_failed' };
        return { ok: true, files };
    }

    const candidates = resolved.videoCandidates?.length
        ? resolved.videoCandidates
        : resolved.videoUrl
          ? [{ url: resolved.videoUrl }]
          : [];
    if (!candidates.length) return { ok: false, error: 'no_video_url' };

    const filename = `${base}.mp4`;
    const dest = path.join(mediaDir, filename);
    try {
        await downloadToFile(candidates, dest);
    } catch (err) {
        return { ok: false, error: `download_failed: ${err.message}` };
    }

    return { ok: true, files: [{ url: `/media-files/${encodeURIComponent(filename)}`, type: 'video' }] };
}

module.exports = {
    downloadMedia,
};
