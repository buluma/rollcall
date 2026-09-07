'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('../lib/tiktokClient', () => ({ resolveVideo: jest.fn() }));
jest.mock('../lib/resilientDownloader', () => ({ downloadToFile: jest.fn() }));

const tiktokClient = require('../lib/tiktokClient');
const { downloadToFile } = require('../lib/resilientDownloader');
const { downloadMedia } = require('../lib/tiktokDownload');

describe('tiktokDownload.downloadMedia', () => {
    let mediaDir;

    beforeEach(() => {
        jest.resetAllMocks();
        mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-download-'));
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
