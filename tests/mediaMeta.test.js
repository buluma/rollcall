'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../lib/resilientDownloader', () => ({ downloadToFile: jest.fn() }));

describe('mediaMeta', () => {
    let dataDir;
    let origEnv;

    beforeEach(() => {
        origEnv = { ...process.env };
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-mm-data-'));
        process.env.FACE_DATA_DIR = dataDir;
        jest.resetModules();
        jest.clearAllMocks();
    });

    afterEach(() => {
        process.env = origEnv;
        fs.rmSync(dataDir, { recursive: true, force: true });
        jest.resetModules();
    });

    test('getAllMediaMeta() returns {} when no store file exists yet', () => {
        const mediaMeta = require('../lib/mediaMeta');
        expect(mediaMeta.getAllMediaMeta()).toEqual({});
    });

    test('setMediaMeta() persists and merges rather than replacing wholesale', () => {
        const mediaMeta = require('../lib/mediaMeta');
        mediaMeta.setMediaMeta('clip.mp4', { author: 'Alice', createdAt: 100 });
        mediaMeta.setMediaMeta('clip.mp4', { description: 'hello' });

        const meta = mediaMeta.getMediaMeta('clip.mp4');
        expect(meta).toEqual({ author: 'Alice', createdAt: 100, description: 'hello' });

        // Persisted to disk, not just in-memory — a fresh require (simulating
        // a new process) sees it too.
        jest.resetModules();
        const reloaded = require('../lib/mediaMeta');
        expect(reloaded.getMediaMeta('clip.mp4')).toEqual(meta);
    });

    test('getMediaMeta() returns null for an unknown file', () => {
        const mediaMeta = require('../lib/mediaMeta');
        expect(mediaMeta.getMediaMeta('never-downloaded.mp4')).toBeNull();
    });

    test('downloadThumb() downloads and returns a served URL, null on failure or missing source', async () => {
        const { downloadToFile } = require('../lib/resilientDownloader');
        const mediaMeta = require('../lib/mediaMeta');

        downloadToFile.mockResolvedValueOnce({ ok: true });
        const url = await mediaMeta.downloadThumb('https://cdn.example/cover.jpg', 'a-cover.jpg');
        expect(url).toBe('/api/media/media-thumbs/a-cover.jpg');
        expect(downloadToFile).toHaveBeenCalledWith(
            [{ url: 'https://cdn.example/cover.jpg' }],
            expect.stringContaining('a-cover.jpg'),
        );

        expect(await mediaMeta.downloadThumb(null, 'b-cover.jpg')).toBeNull();

        downloadToFile.mockRejectedValueOnce(new Error('network'));
        expect(await mediaMeta.downloadThumb('https://cdn.example/x.jpg', 'c-cover.jpg')).toBeNull();
    });

    test('deleteMediaMeta() removes the record and its thumbnail files, no-ops for an unknown file', () => {
        const mediaMeta = require('../lib/mediaMeta');

        fs.mkdirSync(mediaMeta.THUMBS_DIR, { recursive: true });
        fs.writeFileSync(path.join(mediaMeta.THUMBS_DIR, 'clip-cover.jpg'), 'bytes');
        fs.writeFileSync(path.join(mediaMeta.THUMBS_DIR, 'clip-avatar.jpg'), 'bytes');

        mediaMeta.setMediaMeta('clip.mp4', {
            author: 'Alice',
            coverUrl: '/api/media/media-thumbs/clip-cover.jpg',
            authorAvatarUrl: '/api/media/media-thumbs/clip-avatar.jpg',
        });

        const removed = mediaMeta.deleteMediaMeta('clip.mp4');
        expect(removed.author).toBe('Alice');
        expect(mediaMeta.getMediaMeta('clip.mp4')).toBeNull();
        expect(fs.existsSync(path.join(mediaMeta.THUMBS_DIR, 'clip-cover.jpg'))).toBe(false);
        expect(fs.existsSync(path.join(mediaMeta.THUMBS_DIR, 'clip-avatar.jpg'))).toBe(false);

        expect(mediaMeta.deleteMediaMeta('never-downloaded.mp4')).toBeNull();
    });
});
