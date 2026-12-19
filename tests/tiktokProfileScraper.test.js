'use strict';

jest.mock('../lib/fetchTransport', () => ({ get: jest.fn(), post: jest.fn() }));
// Paid tikwmapi calls are logged; keep that out of the test output.
jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// tiktokProfileScraper.js also requires jsdom and playwright (for
// resolveUsername(), unused by the tests below) — jsdom's own dependency
// chain (html-encoding-sniffer -> @exodus/bytes) is ESM-only and jest's
// CJS transform can't load it, so both need a stub here or requiring the
// module at all throws before any test runs.
jest.mock('jsdom', () => ({ JSDOM: class {} }));
jest.mock('playwright', () => ({ chromium: { launch: jest.fn() } }));
const browserFallbackTest = typeof Bun === 'undefined' ? it : it.skip;

describe('tiktokProfileScraper', () => {
  let origEnv;
  let http;
  let chromium;

  beforeEach(() => {
    origEnv = { ...process.env };
    jest.resetModules();
    // Re-require after resetModules() — the module registry (and with
    // it, this mock instance) is torn down and rebuilt each reset, so
    // an http reference captured before that point is a different
    // mock object than what the freshly-required scraper module below
    // actually calls into.
    http = require('../lib/fetchTransport');
    chromium = require('playwright').chromium;
  });

  browserFallbackTest(
    'falls back to the browser when the plain profile request has no SSR payload',
    async () => {
      const { resolveUsername, closeBrowser } = require('../lib/tiktokProfileScraper');
      const html = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">${JSON.stringify({
        __DEFAULT_SCOPE__: {
          'webapp.user-detail': {
            userInfo: {
              user: { id: 'browser-id', secUid: 'browser-sec', uniqueId: 'browser-user' },
              stats: { followerCount: 12, followingCount: 3, heartCount: 45, videoCount: 1 },
            },
          },
        },
      })}</script>`;
      const page = {
        goto: jest.fn().mockResolvedValue({ status: () => 200 }),
        waitForFunction: jest.fn().mockResolvedValue(undefined),
        content: jest.fn().mockResolvedValue(html),
        close: jest.fn().mockResolvedValue(undefined),
      };
      chromium.launch.mockResolvedValue({
        isConnected: () => true,
        newPage: jest.fn().mockResolvedValue(page),
        close: jest.fn().mockResolvedValue(undefined),
      });
      http.get.mockResolvedValue({ data: '<html>challenge</html>' });

      await expect(resolveUsername('browseruser')).resolves.toMatchObject({
        ok: true,
        secUid: 'browser-sec',
        uniqueId: 'browser-user',
      });
      expect(page.goto).toHaveBeenCalledWith(
        'https://www.tiktok.com/@browseruser',
        expect.objectContaining({ waitUntil: 'domcontentloaded' }),
      );
      await closeBrowser();
    },
  );

  afterEach(() => {
    process.env = origEnv;
  });

  it('returns ok:false without calling the API when TIKWM_API_KEY is unset', async () => {
    delete process.env.TIKWM_API_KEY;
    const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');

    const result = await fetchPostsViaTikwmApi('someuser');

    expect(result).toEqual({ ok: false, error: 'tikwm_api_key_not_configured' });
    expect(http.get).not.toHaveBeenCalled();
  });

  it('returns ok:false without calling the API when no username is given', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');

    const result = await fetchPostsViaTikwmApi('');

    expect(result).toEqual({ ok: false, error: 'username_required' });
    expect(http.get).not.toHaveBeenCalled();
  });

  it('sends unique_id/count/cursor as query params and the key as x-tikwmapi-key header', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    process.env.TIKWM_API_BASE_URL = 'https://api.tikwmapi.example';
    const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockResolvedValue({ data: { code: 0, data: { videos: [] } } });

    await fetchPostsViaTikwmApi('someuser', { count: 15, cursor: 30 });

    expect(http.get).toHaveBeenCalledWith(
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
    http.get.mockResolvedValue({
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
              music_info: {
                id: '555',
                title: 'original sound',
                author: 'Some User',
                original: true,
              },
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
          music: { id: '555', title: 'original sound', author: 'Some User', original: true },
        },
      ],
      hasMore: true,
      cursor: 1788534031735,
    });
  });

  it('returns ok:false with the API error code/message when code is non-zero', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockResolvedValue({
      data: { code: 10401, msg: 'Invalid API key in request' },
    });

    const result = await fetchPostsViaTikwmApi('someuser');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('api_error:10401:Invalid API key in request');
  });

  it('returns ok:false when the request itself throws', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

    const result = await fetchPostsViaTikwmApi('someuser');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('fetch_failed:timeout of 15000ms exceeded');
  });
});

describe('tiktokProfileScraper.fetchAllPostsViaTikwmApi', () => {
  let origEnv;
  let http;

  // Builds one /user/posts response page, same shape http.get resolves
  // with in the fetchPostsViaTikwmApi describe block above.
  const page = (ids, { hasMore = true, cursor = 0 } = {}) => ({
    data: {
      code: 0,
      data: {
        videos: ids.map((id) => ({ video_id: id, author: {} })),
        hasMore,
        cursor,
      },
    },
  });

  beforeEach(() => {
    origEnv = { ...process.env };
    jest.resetModules();
    http = require('../lib/fetchTransport');
    process.env.TIKWM_API_KEY = 'test-key';
  });

  afterEach(() => {
    process.env = origEnv;
  });

  it('returns ok:false without calling the API when TIKWM_API_KEY is unset', async () => {
    delete process.env.TIKWM_API_KEY;
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');

    const result = await fetchAllPostsViaTikwmApi('someuser');

    expect(result).toEqual({ ok: false, error: 'tikwm_api_key_not_configured' });
    expect(http.get).not.toHaveBeenCalled();
  });

  it('walks cursor across pages until `count` videos are collected', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get
      .mockResolvedValueOnce(page(['1', '2', '3'], { hasMore: true, cursor: 3 }))
      .mockResolvedValueOnce(page(['4', '5', '6'], { hasMore: true, cursor: 6 }));

    const result = await fetchAllPostsViaTikwmApi('someuser', { count: 5, pageSize: 3 });

    expect(http.get).toHaveBeenCalledTimes(2);
    expect(http.get).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({ params: { unique_id: 'someuser', count: 3, cursor: 0 } }),
    );
    expect(http.get).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({ params: { unique_id: 'someuser', count: 3, cursor: 3 } }),
    );
    // Sliced to `count` even though the 2nd page overshot it (6 collected, 5 asked for).
    expect(result.ok).toBe(true);
    expect(result.videos.map((v) => v.id)).toEqual(['1', '2', '3', '4', '5']);
  });

  it('dedupes videos repeated across pages instead of double-counting them', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get
      .mockResolvedValueOnce(page(['1', '2'], { hasMore: true, cursor: 2 }))
      .mockResolvedValueOnce(page(['2', '3'], { hasMore: true, cursor: 4 }));

    const result = await fetchAllPostsViaTikwmApi('someuser', { count: 3, pageSize: 2 });

    expect(result.videos.map((v) => v.id)).toEqual(['1', '2', '3']);
  });

  it('stops once the API reports hasMore:false, short of `count`', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockResolvedValueOnce(page(['1', '2'], { hasMore: false, cursor: 2 }));

    const result = await fetchAllPostsViaTikwmApi('someuser', { count: 50 });

    expect(http.get).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, videos: expect.any(Array), hasMore: false, cursor: 2 });
    expect(result.videos.map((v) => v.id)).toEqual(['1', '2']);
  });

  it('stops when a page returns nothing new, even if it claims hasMore:true', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get
      .mockResolvedValueOnce(page(['1', '2'], { hasMore: true, cursor: 2 }))
      .mockResolvedValueOnce(page(['1', '2'], { hasMore: true, cursor: 2 })); // stale repeat

    const result = await fetchAllPostsViaTikwmApi('someuser', { count: 50 });

    expect(http.get).toHaveBeenCalledTimes(2);
    expect(result.videos.map((v) => v.id)).toEqual(['1', '2']);
  });

  it('scales the default page size so a large `count` stays reachable within the page cap', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockImplementation((_url, { params }) =>
      Promise.resolve(
        page(
          Array.from({ length: params.count }, (_, i) => `${params.cursor + i}`),
          { hasMore: true, cursor: params.cursor + params.count },
        ),
      ),
    );

    // TIKWM_MAX_PAGES = 10 — a flat pageSize of 20 could never reach
    // 300 (10 * 20 = 200), so this only passes if pageSize scales up.
    const result = await fetchAllPostsViaTikwmApi('someuser', { count: 300 });

    expect(http.get).toHaveBeenCalledTimes(10);
    expect(result.ok).toBe(true);
    expect(result.videos).toHaveLength(300);
  });

  it('caps total pages fetched (quota safety net) rather than paging forever', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    let nextId = 0;
    http.get.mockImplementation(() =>
      Promise.resolve(page([String(nextId++)], { hasMore: true, cursor: nextId })),
    );

    const result = await fetchAllPostsViaTikwmApi('someuser', { count: 9999 });

    // TIKWM_MAX_PAGES = 10, one new video per page here.
    expect(http.get).toHaveBeenCalledTimes(10);
    expect(result.ok).toBe(true);
    expect(result.videos).toHaveLength(10);
  });

  it('returns the failure when the very first page fails', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockResolvedValueOnce({
      data: { code: 10401, msg: 'Invalid API key in request' },
    });

    const result = await fetchAllPostsViaTikwmApi('someuser');

    expect(result).toEqual({ ok: false, error: 'api_error:10401:Invalid API key in request' });
  });

  it('rejects partial scheduled listings and preserves Retry-After', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get
      .mockResolvedValueOnce(page(['1', '2'], { hasMore: true, cursor: 2 }))
      .mockRejectedValueOnce(
        Object.assign(Error('HTTP 429'), {
          response: { status: 429, headers: { 'retry-after': '180' } },
        }),
      );
    expect(
      await fetchAllPostsViaTikwmApi('someuser', { count: 50, pageSize: 2, strict: true }),
    ).toMatchObject({ ok: false, retryAfter: '180' });
  });

  it('returns whatever was already collected if a later page fails', async () => {
    const { fetchAllPostsViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get
      .mockResolvedValueOnce(page(['1', '2'], { hasMore: true, cursor: 2 }))
      .mockResolvedValueOnce({ data: { code: -1, msg: 'rate limited' } });

    const result = await fetchAllPostsViaTikwmApi('someuser', { count: 50, pageSize: 2 });

    expect(result.ok).toBe(true);
    expect(result.videos.map((v) => v.id)).toEqual(['1', '2']);
  });
});

describe('tiktokProfileScraper.fetchFollowingViaTikwmApi', () => {
  let origEnv;
  let http;

  beforeEach(() => {
    origEnv = { ...process.env };
    jest.resetModules();
    http = require('../lib/fetchTransport');
  });

  afterEach(() => {
    process.env = origEnv;
  });

  it('returns ok:false without calling the API when TIKWM_API_KEY is unset', async () => {
    delete process.env.TIKWM_API_KEY;
    const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');

    const result = await fetchFollowingViaTikwmApi('someuser');

    expect(result).toEqual({ ok: false, error: 'tikwm_api_key_not_configured' });
    expect(http.get).not.toHaveBeenCalled();
  });

  it('returns ok:false without calling the API when no username is given', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');

    const result = await fetchFollowingViaTikwmApi('');

    expect(result).toEqual({ ok: false, error: 'username_required' });
    expect(http.get).not.toHaveBeenCalled();
  });

  // Two live-confirmed API calls, in order: /user/info resolves @handle
  // -> numeric user_id (the following endpoint takes no unique_id path
  // at all), then /user/following is called with that id — see the
  // function's own docstring for how this was found.
  const mockUserInfo = (userId) =>
    http.get.mockResolvedValueOnce({
      data: { code: 0, msg: 'success', data: { user: { id: userId } } },
    });

  it('sends user_id (resolved via /user/info) and count as query params, no cursor', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    process.env.TIKWM_API_BASE_URL = 'https://api.tikwmapi.example';
    const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
    mockUserInfo('107955');
    http.get.mockResolvedValueOnce({ data: { code: 0, data: { followings: [] } } });

    await fetchFollowingViaTikwmApi('someuser', { count: 15 });

    expect(http.get).toHaveBeenNthCalledWith(
      1,
      'https://api.tikwmapi.example/user/info',
      expect.objectContaining({
        params: { unique_id: 'someuser' },
        headers: { 'x-tikwmapi-key': 'test-key' },
      }),
    );
    expect(http.get).toHaveBeenNthCalledWith(
      2,
      'https://api.tikwmapi.example/user/following',
      expect.objectContaining({
        params: { user_id: '107955', count: 15, cursor: 0 },
        headers: { 'x-tikwmapi-key': 'test-key' },
      }),
    );
  });

  // History uses the owner's own following count to tell a complete list from an
  // empty or short provider answer before marking anyone unfollowed.
  it("returns the owner's following count from /user/info", async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockResolvedValueOnce({
      data: { code: 0, data: { user: { id: '107955' }, stats: { followingCount: 80 } } },
    });
    http.get.mockResolvedValueOnce({
      data: { code: 0, data: { followings: [], hasMore: false, total: 0 } },
    });
    expect(await fetchFollowingViaTikwmApi('someuser')).toMatchObject({
      ok: true,
      users: [],
      followingCount: 80,
    });
  });

  it('maps a successful response (data.followings) to a normalised user list', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
    mockUserInfo('107955');
    http.get.mockResolvedValueOnce({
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
      ownerUid: '107955',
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
    http.get.mockResolvedValueOnce({
      data: { code: -1, msg: 'unique_id is invalid' },
    });

    const result = await fetchFollowingViaTikwmApi('someuser');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('api_error:-1:unique_id is invalid');
    expect(http.get).toHaveBeenCalledTimes(1); // never reaches /user/following
  });

  it('returns a distinct user_id_not_found (not api_error:0:...) when /user/info succeeds with no id', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockResolvedValueOnce({
      data: { code: 0, msg: 'success', data: { user: {} } },
    });

    const result = await fetchFollowingViaTikwmApi('someuser');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('user_id_not_found');
    expect(http.get).toHaveBeenCalledTimes(1); // never reaches /user/following
  });

  it('returns ok:false with the API error code/message when /user/following fails (e.g. hidden list)', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
    mockUserInfo('107955');
    http.get.mockResolvedValueOnce({
      data: { code: -1, msg: 'Profile user is hiding following list.' },
    });

    const result = await fetchFollowingViaTikwmApi('someuser');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('api_error:-1:Profile user is hiding following list.');
  });

  it('returns ok:false when a request throws', async () => {
    process.env.TIKWM_API_KEY = 'test-key';
    const { fetchFollowingViaTikwmApi } = require('../lib/tiktokProfileScraper');
    http.get.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

    const result = await fetchFollowingViaTikwmApi('someuser');

    expect(result.ok).toBe(false);
    expect(result.error).toBe('fetch_failed:timeout of 15000ms exceeded');
  });
});
