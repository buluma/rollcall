'use strict';

jest.mock('axios');
// Factory mock — see tests/tiktokRoutes.test.js for why (jsdom/ESM under jest).
jest.mock('../lib/tiktokProfileScraper', () => ({
    resolveUsername: jest.fn(),
    fetchPosts: jest.fn(),
}));

const axios = require('axios');
const tiktokScraper = require('../lib/tiktokProfileScraper');
const { resolveVideo, extractHandle, extractVideoId } = require('../lib/tiktokClient');

describe('tiktokClient.resolveVideo', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        // TikTok-API strategy has no video id to match against for these
        // plain (non vm./vt. short-link) test URLs, so it throws internally
        // and every test below exercises the TikWM fallback.
    });

    it('prefers the watermark-free "play" URL over "wmplay" from TikWM', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: {
                    play: 'https://cdn.example/clean.mp4',
                    wmplay: 'https://cdn.example/watermarked.mp4',
                    wm: 1,
                    id: 'abc',
                },
            },
        });

        const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

        expect(result.ok).toBe(true);
        expect(result.videoUrl).toBe('https://cdn.example/clean.mp4');
    });

    it('falls back to hdplay when only hdplay is present (not null)', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: {
                    hdplay: 'https://cdn.example/hd.mp4',
                    wm: 0,
                    id: 'abc',
                },
            },
        });

        const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

        expect(result.ok).toBe(true);
        expect(result.videoUrl).toBe('https://cdn.example/hd.mp4');
    });

    it('only uses wmplay as a last resort when play/hdplay are absent', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: {
                    wmplay: 'https://cdn.example/watermarked-only.mp4',
                    wm: 1,
                    id: 'abc',
                },
            },
        });

        const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

        expect(result.ok).toBe(true);
        expect(result.videoUrl).toBe('https://cdn.example/watermarked-only.mp4');
    });

    it('does not clobber an hd quality pick with wmplay afterward', async () => {
        axios.get.mockResolvedValue({
            data: {
                data: {
                    play: 'https://cdn.example/sd.mp4',
                    hdplay: 'https://cdn.example/hd.mp4',
                    wmplay: 'https://cdn.example/watermarked.mp4',
                    wm: 1,
                    id: 'abc',
                },
            },
        });

        const result = await resolveVideo('https://www.tiktok.com/@user/video/123', 'hd');

        expect(result.videoUrl).toBe('https://cdn.example/hd.mp4');
    });

    it('TikTok-API strategy matches the specific requested video by aweme id', async () => {
        tiktokScraper.resolveUsername.mockResolvedValue({ ok: true, secUid: 'sec1' });
        tiktokScraper.fetchPosts.mockResolvedValue({
            ok: true,
            videos: [
                { id: '999', videoUrl: 'https://cdn.example/wrong-video.mp4' },
                { id: '123', videoUrl: 'https://cdn.example/right-video.mp4' },
            ],
        });

        const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

        expect(result.ok).toBe(true);
        expect(result.videoUrl).toBe('https://cdn.example/right-video.mp4');
        expect(result.api).toBe('TikTok API');
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('falls through to TikWM when the TikTok-API result has no matching aweme id', async () => {
        tiktokScraper.resolveUsername.mockResolvedValue({ ok: true, secUid: 'sec1' });
        tiktokScraper.fetchPosts.mockResolvedValue({
            ok: true,
            videos: [{ id: '999', videoUrl: 'https://cdn.example/wrong-video.mp4' }],
        });
        axios.get.mockResolvedValue({
            data: { data: { play: 'https://cdn.example/tikwm-fallback.mp4', wm: 0, id: 'abc' } },
        });

        const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

        expect(result.ok).toBe(true);
        expect(result.videoUrl).toBe('https://cdn.example/tikwm-fallback.mp4');
        expect(result.api).toBe('TikWM');
    });
});

describe('tiktokClient.extractHandle', () => {
    it('extracts the @handle from a canonical video URL', () => {
        expect(
            extractHandle(
                'https://www.tiktok.com/@nze.kookie/video/7659125884741520647?is_from_webapp=1',
            ),
        ).toBe('@nze.kookie');
    });

    it('extracts the @handle from a canonical photo-post URL', () => {
        expect(extractHandle('https://www.tiktok.com/@nze.kookie/photo/123')).toBe('@nze.kookie');
    });

    it('returns null for a short link (no @handle present)', () => {
        expect(extractHandle('https://vt.tiktok.com/ZSabc123/')).toBeNull();
    });

    it('returns null for an empty/undefined URL', () => {
        expect(extractHandle('')).toBeNull();
        expect(extractHandle(undefined)).toBeNull();
    });
});

describe('tiktokClient.extractVideoId', () => {
    it('extracts the numeric id from a canonical video URL', () => {
        expect(
            extractVideoId(
                'https://www.tiktok.com/@nze.kookie/video/7659125884741520647?is_from_webapp=1',
            ),
        ).toBe('7659125884741520647');
    });

    it('matches the same id regardless of handle in the URL', () => {
        const a = extractVideoId('https://www.tiktok.com/@old_handle/video/111');
        const b = extractVideoId('https://www.tiktok.com/@new_handle/video/111');
        expect(a).toBe(b);
        expect(a).toBe('111');
    });

    it('also extracts the id from a canonical photo-post URL', () => {
        // TikTok redirects a short link to /photo/<id> for a photo post,
        // not /video/<id> — the id itself is drawn from the same id space
        // either way (confirmed live: a /video/<id> URL built for a photo
        // post downloads it correctly), so this must match too or a photo
        // post downloaded via a short link can never be recognized as
        // already-downloaded on a later run (see tiktokDownload.js's
        // downloadMedia, which persists resolveShareUrl()'s canonical URL
        // as sourceUrl specifically so this matches it).
        expect(extractVideoId('https://www.tiktok.com/@nze.kookie/photo/123')).toBe('123');
    });

    it('returns null for a short link (never resolved to its canonical form)', () => {
        expect(extractVideoId('https://vt.tiktok.com/ZSabc123/')).toBeNull();
    });

    it('returns null for an empty/undefined URL', () => {
        expect(extractVideoId('')).toBeNull();
        expect(extractVideoId(undefined)).toBeNull();
    });
});
