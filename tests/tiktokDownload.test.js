'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../lib/tiktokClient', () => ({
    resolveVideo: jest.fn(),
    resolveShareUrl: jest.fn(async (url) => url),
    extractHandle: jest.fn(() => null),
}));
jest.mock('../lib/resilientDownloader', () => ({ downloadToFile: jest.fn() }));

const tiktokClient = require('../lib/tiktokClient');
const { downloadToFile } = require('../lib/resilientDownloader');
const { downloadMedia } = require('../lib/tiktokDownload');

describe('tiktokDownload.downloadMedia', () => {
    let mediaDir;

    beforeEach(() => {
        jest.resetAllMocks();
        mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-download-'));
        // resetAllMocks() wipes the factory's default implementations too —
        // reinstate them here so every existing test (which doesn't care
        // about handle extraction) doesn't have to set these up itself.
        tiktokClient.resolveShareUrl.mockImplementation(async (url) => url);
        tiktokClient.extractHandle.mockReturnValue(null);
    });

    afterEach(() => {
        fs.rmSync(mediaDir, { recursive: true, force: true });
    });

    it('propagates a resolve failure without touching disk', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({ ok: false, error: 'all_strategies_failed' });

        const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

        expect(result).toEqual({ ok: false, error: 'all_strategies_failed' });
        expect(downloadToFile).not.toHaveBeenCalled();
    });

    it('downloads a video and returns a video file descriptor', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({
            ok: true,
            videoUrl: 'https://cdn.example/clean.mp4',
            videoCandidates: [{ url: 'https://cdn.example/clean.mp4' }],
        });
        downloadToFile.mockResolvedValue({ ok: true });

        const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

        expect(result.ok).toBe(true);
        expect(result.files).toHaveLength(1);
        expect(result.files[0].type).toBe('video');
        expect(result.files[0].url).toMatch(/^\/media-files\/tiktok-.*\.mp4$/);
        expect(downloadToFile).toHaveBeenCalledWith(
            [{ url: 'https://cdn.example/clean.mp4' }],
            expect.stringContaining(mediaDir),
        );
    });

    it('downloads each image of a photo post', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({
            ok: true,
            isPhotoPost: true,
            images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg'],
        });
        downloadToFile.mockResolvedValue({ ok: true });

        const result = await downloadMedia('https://www.tiktok.com/@u/photo/1', mediaDir);

        expect(result.ok).toBe(true);
        expect(result.files).toHaveLength(2);
        expect(result.files.every((f) => f.type === 'image')).toBe(true);
        expect(downloadToFile).toHaveBeenCalledTimes(2);
    });

    it('skips a failed image but keeps the rest of the photo post', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({
            ok: true,
            isPhotoPost: true,
            images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg'],
        });
        downloadToFile.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({ ok: true });

        const result = await downloadMedia('https://www.tiktok.com/@u/photo/1', mediaDir);

        expect(result.ok).toBe(true);
        expect(result.files).toHaveLength(1);
    });

    it('attaches the @handle extracted from the (possibly short-link-resolved) URL to a video file', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({
            ok: true,
            videoUrl: 'https://cdn.example/clean.mp4',
        });
        tiktokClient.resolveShareUrl.mockResolvedValue(
            'https://www.tiktok.com/@nze.kookie/video/7659125884741520647',
        );
        tiktokClient.extractHandle.mockReturnValue('@nze.kookie');
        downloadToFile.mockResolvedValue({ ok: true });

        const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

        expect(tiktokClient.resolveShareUrl).toHaveBeenCalledWith('https://vt.tiktok.com/x');
        expect(result.files[0].sourceHandle).toBe('@nze.kookie');
    });

    it('attaches the handle to every image of a photo post', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({
            ok: true,
            isPhotoPost: true,
            images: ['https://cdn.example/1.jpg', 'https://cdn.example/2.jpg'],
        });
        tiktokClient.extractHandle.mockReturnValue('@nze.kookie');
        downloadToFile.mockResolvedValue({ ok: true });

        const result = await downloadMedia('https://www.tiktok.com/@nze.kookie/photo/1', mediaDir);

        expect(result.files.every((f) => f.sourceHandle === '@nze.kookie')).toBe(true);
    });

    it('leaves sourceHandle null (not throwing) when the handle can\'t be resolved', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({
            ok: true,
            videoUrl: 'https://cdn.example/clean.mp4',
        });
        tiktokClient.resolveShareUrl.mockRejectedValue(new Error('short_link_unresolved'));
        downloadToFile.mockResolvedValue({ ok: true });

        const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

        expect(result.ok).toBe(true);
        expect(result.files[0].sourceHandle).toBeNull();
    });

    it('fails when no video URL/candidates are resolved', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({ ok: true });

        const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

        expect(result).toEqual({ ok: false, error: 'no_video_url' });
    });

    it('fails cleanly when the video download itself fails', async () => {
        tiktokClient.resolveVideo.mockResolvedValue({
            ok: true,
            videoUrl: 'https://cdn.example/clean.mp4',
        });
        downloadToFile.mockRejectedValue(new Error('all candidates failed'));

        const result = await downloadMedia('https://vt.tiktok.com/x', mediaDir);

        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/download_failed/);
    });
});
