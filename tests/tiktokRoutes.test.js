'use strict';

const request = require('supertest');
const express = require('express');

// Factory mocks (rather than bare jest.mock(path)) so jest never has to
// require the real modules — tiktokProfileScraper pulls in jsdom, which
// ships ESM-only transitive deps that jest's CJS auto-mock loader chokes on.
jest.mock('../lib/tiktokClient', () => ({ resolveVideo: jest.fn() }));
jest.mock('../lib/tiktokProfileScraper', () => ({ getProfileWithPosts: jest.fn() }));
jest.mock('../lib/tiktokDownload', () => ({ downloadMedia: jest.fn(), refreshMeta: jest.fn() }));
jest.mock('../lib/mediaMeta', () => ({ getRefreshCandidates: jest.fn(() => []) }));

const tiktokClient = require('../lib/tiktokClient');
const tiktokScraper = require('../lib/tiktokProfileScraper');
const tiktokDownload = require('../lib/tiktokDownload');
const mediaMeta = require('../lib/mediaMeta');
const { createTiktokRoutes } = require('../lib/tiktokRoutes');

function buildApp(options) {
    const app = express();
    app.use(express.json());
    app.use('/tiktok', createTiktokRoutes(options));
    return app;
}

describe('tiktokRoutes', () => {
    beforeEach(() => {
        jest.resetAllMocks();
    });

    describe('POST /tiktok/resolve', () => {
        it('400s when url missing', async () => {
            const res = await request(buildApp()).post('/tiktok/resolve').send({});
            expect(res.status).toBe(400);
            expect(res.body.ok).toBe(false);
        });

        it('returns the resolved video on success', async () => {
            tiktokClient.resolveVideo.mockResolvedValue({
                ok: true,
                videoUrl: 'https://example.com/video.mp4',
                api: 'TikWM',
            });

            const res = await request(buildApp())
                .post('/tiktok/resolve')
                .send({ url: 'https://vt.tiktok.com/abc123' });

            expect(res.status).toBe(200);
            expect(res.body.videoUrl).toBe('https://example.com/video.mp4');
            expect(tiktokClient.resolveVideo).toHaveBeenCalledWith(
                'https://vt.tiktok.com/abc123',
                undefined,
            );
        });

        it('passes hd quality through', async () => {
            tiktokClient.resolveVideo.mockResolvedValue({ ok: true, videoUrl: 'x' });
            await request(buildApp())
                .post('/tiktok/resolve')
                .send({ url: 'https://vt.tiktok.com/abc123', quality: 'hd' });
            expect(tiktokClient.resolveVideo).toHaveBeenCalledWith(
                'https://vt.tiktok.com/abc123',
                'hd',
            );
        });

        it('502s when all strategies fail', async () => {
            tiktokClient.resolveVideo.mockResolvedValue({
                ok: false,
                error: 'all_strategies_failed',
            });

            const res = await request(buildApp())
                .post('/tiktok/resolve')
                .send({ url: 'https://vt.tiktok.com/abc123' });

            expect(res.status).toBe(502);
            expect(res.body.ok).toBe(false);
        });

        it('400s (not 500) when url is a non-string truthy value', async () => {
            const res = await request(buildApp()).post('/tiktok/resolve').send({ url: true });
            expect(res.status).toBe(400);
            expect(res.body.ok).toBe(false);
            expect(tiktokClient.resolveVideo).not.toHaveBeenCalled();
        });
    });

    describe('POST /tiktok/download', () => {
        it('503s when no downloadDir is configured', async () => {
            const res = await request(buildApp()).post('/tiktok/download').send({ url: 'x' });
            expect(res.status).toBe(503);
            expect(res.body.ok).toBe(false);
            expect(tiktokDownload.downloadMedia).not.toHaveBeenCalled();
        });

        it('400s when url missing', async () => {
            const res = await request(buildApp({ downloadDir: '/tmp/media' }))
                .post('/tiktok/download')
                .send({});
            expect(res.status).toBe(400);
        });

        it('500s as JSON (not a bare 500 HTML page) when downloadMedia throws', async () => {
            tiktokDownload.downloadMedia.mockRejectedValue(new Error('EACCES: permission denied'));

            const res = await request(buildApp({ downloadDir: '/tmp/media' }))
                .post('/tiktok/download')
                .send({ url: 'https://vt.tiktok.com/abc123' });

            expect(res.status).toBe(500);
            expect(res.body.ok).toBe(false);
            expect(res.body.error).toMatch(/storage_error/);
        });

        it('downloads, returns files, and fires onDownloaded', async () => {
            tiktokDownload.downloadMedia.mockResolvedValue({
                ok: true,
                files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
            });
            const onDownloaded = jest.fn();

            const res = await request(buildApp({ downloadDir: '/tmp/media', onDownloaded }))
                .post('/tiktok/download')
                .send({ url: 'https://vt.tiktok.com/abc123', quality: 'hd' });

            expect(res.status).toBe(200);
            expect(res.body.files).toHaveLength(1);
            expect(tiktokDownload.downloadMedia).toHaveBeenCalledWith(
                'https://vt.tiktok.com/abc123',
                '/tmp/media',
                { quality: 'hd' },
            );
            expect(onDownloaded).toHaveBeenCalledWith([
                { url: '/media-files/tiktok-1.mp4', type: 'video' },
            ]);
        });

        it('502s when download fails, without calling onDownloaded', async () => {
            tiktokDownload.downloadMedia.mockResolvedValue({
                ok: false,
                error: 'no_video_url',
            });
            const onDownloaded = jest.fn();

            const res = await request(buildApp({ downloadDir: '/tmp/media', onDownloaded }))
                .post('/tiktok/download')
                .send({ url: 'https://vt.tiktok.com/abc123' });

            expect(res.status).toBe(502);
            expect(onDownloaded).not.toHaveBeenCalled();
        });

        it('still returns the download result if onDownloaded throws', async () => {
            tiktokDownload.downloadMedia.mockResolvedValue({
                ok: true,
                files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
            });
            const onDownloaded = jest.fn(() => {
                throw new Error('indexing exploded');
            });

            const res = await request(buildApp({ downloadDir: '/tmp/media', onDownloaded }))
                .post('/tiktok/download')
                .send({ url: 'https://vt.tiktok.com/abc123' });

            expect(res.status).toBe(200);
            expect(res.body.ok).toBe(true);
        });
    });

    describe('GET /tiktok/profile/:username', () => {
        it('returns profile data on success', async () => {
            tiktokScraper.getProfileWithPosts.mockResolvedValue({
                ok: true,
                profile: { uniqueId: 'someuser', followerCount: 42 },
                videos: [],
            });

            const res = await request(buildApp()).get('/tiktok/profile/someuser');

            expect(res.status).toBe(200);
            expect(res.body.profile.uniqueId).toBe('someuser');
            expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledWith('someuser');
        });

        it('404s when profile not found', async () => {
            tiktokScraper.getProfileWithPosts.mockResolvedValue({
                ok: false,
                error: 'user_not_found',
            });

            const res = await request(buildApp()).get('/tiktok/profile/nobody');

            expect(res.status).toBe(404);
            expect(res.body.error).toBe('user_not_found');
        });

        it('502s (not 404) on non-not-found scraper failures', async () => {
            tiktokScraper.getProfileWithPosts.mockResolvedValue({
                ok: false,
                error: 'fetch_failed:timeout',
            });

            const res = await request(buildApp()).get('/tiktok/profile/someuser');

            expect(res.status).toBe(502);
            expect(res.body.error).toBe('fetch_failed:timeout');
        });
    });

    describe('POST /tiktok/refresh-meta', () => {
        // Real 1.5s delay between candidates (see REFRESH_DELAY_MS in
        // lib/tiktokRoutes.js) — same trade-off tests/faceRoutes.test.js
        // already makes for its own retry-delay coverage rather than
        // fighting fake timers against supertest's real sockets.
        it('processes each stale candidate, pacing requests between them, and summarizes results', async () => {
            mediaMeta.getRefreshCandidates.mockReturnValue([
                { relPath: 'a.mp4', sourceUrl: 'https://tiktok.com/a' },
                { relPath: 'b.mp4', sourceUrl: 'https://tiktok.com/b' },
            ]);
            tiktokDownload.refreshMeta
                .mockResolvedValueOnce({ ok: true, relPath: 'a.mp4' })
                .mockResolvedValueOnce({ ok: false, relPath: 'b.mp4', error: 'video_not_found' });

            const res = await request(buildApp()).post('/tiktok/refresh-meta').send({ limit: 20 });

            expect(mediaMeta.getRefreshCandidates).toHaveBeenCalledWith(20);
            expect(tiktokDownload.refreshMeta).toHaveBeenNthCalledWith(
                1,
                'a.mp4',
                'https://tiktok.com/a',
            );
            expect(tiktokDownload.refreshMeta).toHaveBeenNthCalledWith(
                2,
                'b.mp4',
                'https://tiktok.com/b',
            );
            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                ok: true,
                processed: 2,
                refreshed: 1,
                failed: [{ ok: false, relPath: 'b.mp4', error: 'video_not_found' }],
            });
        }, 10000);

        it('clamps limit to [1, 50], defaulting to 15', async () => {
            mediaMeta.getRefreshCandidates.mockReturnValue([]);

            await request(buildApp()).post('/tiktok/refresh-meta').send({ limit: 999 });
            expect(mediaMeta.getRefreshCandidates).toHaveBeenCalledWith(50);

            mediaMeta.getRefreshCandidates.mockClear();
            await request(buildApp()).post('/tiktok/refresh-meta').send({});
            expect(mediaMeta.getRefreshCandidates).toHaveBeenCalledWith(15);
        });

        it('clamps an explicit limit:0 to the floor of 1 rather than silently falling back to the default', async () => {
            mediaMeta.getRefreshCandidates.mockReturnValue([]);

            await request(buildApp()).post('/tiktok/refresh-meta').send({ limit: 0 });

            expect(mediaMeta.getRefreshCandidates).toHaveBeenCalledWith(1);
        });

        it('rejects a second request while one is in progress (409), and releases the lock once it finishes', async () => {
            let resolveFirstRefresh;
            mediaMeta.getRefreshCandidates.mockReturnValueOnce([
                { relPath: 'a.mp4', sourceUrl: 'https://tiktok.com/a' },
            ]);
            tiktokDownload.refreshMeta.mockImplementationOnce(
                () => new Promise((resolve) => { resolveFirstRefresh = resolve; }),
            );

            const app = buildApp();
            const firstReq = request(app).post('/tiktok/refresh-meta').send({});
            // supertest's Test object is a lazy thenable — it doesn't
            // actually send the request until something .then()s/awaits
            // it, so kick it off now rather than waiting until `await
            // firstReq` further down (which would deadlock the poll
            // loop below: nothing to detect if the request was never sent).
            firstReq.catch(() => {});
            // Wait until refreshMeta has actually been invoked — i.e. the
            // first request's handler has definitely run and taken the
            // lock — rather than guessing a fixed delay for its socket
            // round-trip to complete, which was flaky under load.
            await new Promise((resolve) => {
                const check = () => {
                    if (tiktokDownload.refreshMeta.mock.calls.length > 0) resolve();
                    else setImmediate(check);
                };
                check();
            });

            const secondRes = await request(app).post('/tiktok/refresh-meta').send({});
            expect(secondRes.status).toBe(409);
            expect(secondRes.body).toEqual({ ok: false, error: 'refresh_already_in_progress' });

            resolveFirstRefresh({ ok: true, relPath: 'a.mp4' });
            const firstRes = await firstReq;
            expect(firstRes.status).toBe(200);

            // Lock released — a request made after the first one finished
            // succeeds rather than 409ing.
            mediaMeta.getRefreshCandidates.mockReturnValueOnce([]);
            const thirdRes = await request(app).post('/tiktok/refresh-meta').send({});
            expect(thirdRes.status).toBe(200);
        }, 10000);
    });
});
