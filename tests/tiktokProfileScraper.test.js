'use strict';

jest.mock('axios');
// tiktokProfileScraper.js also requires jsdom and playwright (for
// resolveUsername(), unused by the tests below) — jsdom's own dependency
// chain (html-encoding-sniffer -> @exodus/bytes) is ESM-only and jest's
// CJS transform can't load it, so both need a stub here or requiring the
// module at all throws before any test runs.
jest.mock('jsdom', () => ({ JSDOM: class {} }));
jest.mock('playwright', () => ({ chromium: {} }));

describe('tiktokProfileScraper.fetchPostsViaTikwmApi', () => {
    let origEnv;
    let axios;

    beforeEach(() => {
        origEnv = { ...process.env };
        jest.resetModules();
        // Re-require after resetModules() — the module registry (and with
        // it, this mock instance) is torn down and rebuilt each reset, so
        // an axios reference captured before that point is a different
        // mock object than what the freshly-required scraper module below
        // actually calls into.
        axios = require('axios');
    });

    afterEach(() => {
        process.env = origEnv;
    });

    it('returns ok:false without calling the API when TIKWM_API_KEY is unset', async () => {
        delete process.env.TIKWM_API_KEY;
        const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');

        const result = await fetchPostsViaTikwmApi('someuser');

        expect(result).toEqual({ ok: false, error: 'tikwm_api_key_not_configured' });
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('returns ok:false without calling the API when no username is given', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');

        const result = await fetchPostsViaTikwmApi('');

        expect(result).toEqual({ ok: false, error: 'username_required' });
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('sends unique_id/count/cursor as query params and the key as x-tikwmapi-key header', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        process.env.TIKWM_API_BASE_URL = 'https://api.tikwmapi.example';
        const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
        axios.get.mockResolvedValue({ data: { code: 0, data: { videos: [] } } });

        await fetchPostsViaTikwmApi('someuser', { count: 15, cursor: 30 });

        expect(axios.get).toHaveBeenCalledWith(
            'https://api.tikwmapi.example/user/posts',
            expect.objectContaining({
                params: { unique_id: 'someuser', count: 15, cursor: 30 },
                headers: { 'x-tikwmapi-key': 'test-key' },
            }),
        );
    });

    it('maps a successful response to the same shape fetchPosts() returns', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
        axios.get.mockResolvedValue({
            data: {
                code: 0,
                msg: 'success',
                data: {
                    videos: [
                        {
                            video_id: '7683195368279985438',
                            title: 'a caption #tag',
                            create_time: 1700000000,
                            duration: 12,
                            play: 'https://cdn.example/no-watermark.mp4',
                            wmplay: 'https://cdn.example/watermarked.mp4',
                            cover: 'https://cdn.example/cover.jpg',
                            author: {
                                id: '107955',
                                unique_id: 'someuser',
                                nickname: 'Some User',
                                avatar: 'https://cdn.example/avatar.jpg',
                            },
                            play_count: 100,
                            digg_count: 10,
                            comment_count: 2,
                            share_count: 1,
                        },
                    ],
                    hasMore: true,
                    cursor: 1788534031735,
                },
            },
        });

        const result = await fetchPostsViaTikwmApi('someuser');

        expect(result).toEqual({
            ok: true,
            videos: [
                {
                    id: '7683195368279985438',
                    desc: 'a caption #tag',
                    createTime: 1700000000,
                    duration: 12,
                    videoUrl: 'https://cdn.example/no-watermark.mp4',
                    cover: 'https://cdn.example/cover.jpg',
                    author: {
                        uid: '107955',
                        uniqueId: 'someuser',
                        nickname: 'Some User',
                        avatar: 'https://cdn.example/avatar.jpg',
                    },
                    stats: {
                        playCount: 100,
                        likeCount: 10,
                        commentCount: 2,
                        shareCount: 1,
                    },
                },
            ],
            hasMore: true,
            cursor: 1788534031735,
        });
    });

    it('returns ok:false with the API error code/message when code is non-zero', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
        axios.get.mockResolvedValue({
            data: { code: 10401, msg: 'Invalid API key in request' },
        });

        const result = await fetchPostsViaTikwmApi('someuser');

        expect(result.ok).toBe(false);
        expect(result.error).toBe('api_error:10401:Invalid API key in request');
    });

    it('returns ok:false when the request itself throws', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
        axios.get.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

        const result = await fetchPostsViaTikwmApi('someuser');

        expect(result.ok).toBe(false);
        expect(result.error).toBe('fetch_failed:timeout of 15000ms exceeded');
    });
});

describe('tiktokProfileScraper.fetchFollowingViaTikwmApi', () => {
    let origEnv;
    let axios;

    beforeEach(() => {
        origEnv = { ...process.env };
        jest.resetModules();
        axios = require('axios');
    });

    afterEach(() => {
        process.env = origEnv;
    });

    it('returns ok:false without calling the API when TIKWM_API_KEY is unset', async () => {
        delete process.env.TIKWM_API_KEY;
        const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');

        const result = await fetchFollowingViaTikwmApi('someuser');

        expect(result).toEqual({ ok: false, error: 'tikwm_api_key_not_configured' });
        expect(axios.get).not.toHaveBeenCalled();
    });

    it('returns ok:false without calling the API when no username is given', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');

        const result = await fetchFollowingViaTikwmApi('');

        expect(result).toEqual({ ok: false, error: 'username_required' });
        expect(axios.get).not.toHaveBeenCalled();
    });

    // Two live-confirmed API calls, in order: /user/info resolves @handle
    // -> numeric user_id (the following endpoint takes no unique_id path
    // at all), then /user/following is called with that id — see the
    // function's own docstring for how this was found.
    const mockUserInfo = (userId) =>
        axios.get.mockResolvedValueOnce({
            data: { code: 0, msg: 'success', data: { user: { id: userId } } },
        });

    it('sends user_id (resolved via /user/info) and count as query params, no cursor', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        process.env.TIKWM_API_BASE_URL = 'https://api.tikwmapi.example';
        const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
        mockUserInfo('107955');
        axios.get.mockResolvedValueOnce({ data: { code: 0, data: { followings: [] } } });

        await fetchFollowingViaTikwmApi('someuser', { count: 15 });

        expect(axios.get).toHaveBeenNthCalledWith(
            1,
            'https://api.tikwmapi.example/user/info',
            expect.objectContaining({
                params: { unique_id: 'someuser' },
                headers: { 'x-tikwmapi-key': 'test-key' },
            }),
        );
        expect(axios.get).toHaveBeenNthCalledWith(
            2,
            'https://api.tikwmapi.example/user/following',
            expect.objectContaining({
                params: { user_id: '107955', count: 15, cursor: 0 },
                headers: { 'x-tikwmapi-key': 'test-key' },
            }),
        );
    });

    it('maps a successful response (data.followings) to a normalised user list', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
        mockUserInfo('107955');
        axios.get.mockResolvedValueOnce({
            data: {
                code: 0,
                msg: 'success',
                data: {
                    followings: [
                        {
                            id: '107955',
                            unique_id: 'someuser',
                            sec_uid: 'MS4wLjABAAAA_secuid',
                            nickname: 'Some User',
                            avatar: 'https://cdn.example/avatar.jpg',
                        },
                    ],
                    hasMore: true,
                    total: 80,
                },
            },
        });

        const result = await fetchFollowingViaTikwmApi('someuser');

        expect(result).toEqual({
            ok: true,
            users: [
                {
                    uid: '107955',
                    uniqueId: 'someuser',
                    secUid: 'MS4wLjABAAAA_secuid',
                    nickname: 'Some User',
                    avatar: 'https://cdn.example/avatar.jpg',
                },
            ],
            hasMore: true,
            total: 80,
        });
    });

    it('returns ok:false with the API error code/message when /user/info fails', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
        axios.get.mockResolvedValueOnce({
            data: { code: -1, msg: 'unique_id is invalid' },
        });

        const result = await fetchFollowingViaTikwmApi('someuser');

        expect(result.ok).toBe(false);
        expect(result.error).toBe('api_error:-1:unique_id is invalid');
        expect(axios.get).toHaveBeenCalledTimes(1); // never reaches /user/following
    });

    it('returns a distinct user_id_not_found (not api_error:0:...) when /user/info succeeds with no id', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
        axios.get.mockResolvedValueOnce({
            data: { code: 0, msg: 'success', data: { user: {} } },
        });

        const result = await fetchFollowingViaTikwmApi('someuser');

        expect(result.ok).toBe(false);
        expect(result.error).toBe('user_id_not_found');
        expect(axios.get).toHaveBeenCalledTimes(1); // never reaches /user/following
    });

    it('returns ok:false with the API error code/message when /user/following fails (e.g. hidden list)', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
        mockUserInfo('107955');
        axios.get.mockResolvedValueOnce({
            data: { code: -1, msg: 'Profile user is hiding following list.' },
        });

        const result = await fetchFollowingViaTikwmApi('someuser');

        expect(result.ok).toBe(false);
        expect(result.error).toBe('api_error:-1:Profile user is hiding following list.');
    });

    it('returns ok:false when a request throws', async () => {
        process.env.TIKWM_API_KEY = 'test-key';
        const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
        axios.get.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

        const result = await fetchFollowingViaTikwmApi('someuser');

        expect(result.ok).toBe(false);
        expect(result.error).toBe('fetch_failed:timeout of 15000ms exceeded');
    });
});
