'use strict';

const request = require('./helpers/nativeFetchRequest');
const express = require('express');

// Factory mocks (rather than bare jest.mock(path)) so jest never has to
// require the real modules — tiktokProfileScraper pulls in jsdom, which
// ships ESM-only transitive deps that jest's CJS auto-mock loader chokes on.
jest.mock('../lib/tiktokClient', () => ({
  resolveVideo: jest.fn(),
  // Real (not mocked) implementation — pure regex, no dependencies, so
  // reimplementing it here is safe and lets the download-profile tests
  // below exercise the actual id-matching behavior rather than a stub.
  extractVideoId: (url) => (url || '').match(/\/video\/(\d+)/)?.[1] || null,
}));
jest.mock('../lib/tiktokProfileScraper', () => ({
  getProfileWithPosts: jest.fn(),
  getProfile: jest.fn(),
  fetchFollowingViaTikwmApi: jest.fn(),
}));
jest.mock('../lib/tiktokDownload', () => ({ downloadMedia: jest.fn(), refreshMeta: jest.fn() }));
jest.mock('../lib/vaultStore', () => ({ list: () => [], listPeople: () => [] }));
jest.mock('../lib/mediaMeta', () => ({
  getRefreshCandidates: jest.fn(() => []),
  getAllMediaMeta: jest.fn(() => ({})),
  getExcludedVideoIds: jest.fn(() => []),
  isVideoIdExcluded: jest.fn(() => false),
}));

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
      expect(tiktokClient.resolveVideo).toHaveBeenCalledWith('https://vt.tiktok.com/abc123', 'hd');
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

  describe('GET /tiktok/profile-summary/:username', () => {
    it('returns the page-scraped profile summary on success', async () => {
      tiktokScraper.getProfile.mockResolvedValue({
        ok: true,
        uniqueId: 'someuser',
        nickname: 'Some User',
        signature: 'bio text',
        avatar: 'https://example.com/avatar.jpg',
        verified: false,
        followerCount: 42,
        followingCount: 3,
        heartCount: 100,
        videoCount: 7,
      });

      const res = await request(buildApp()).get('/tiktok/profile-summary/someuser');

      expect(res.status).toBe(200);
      expect(res.body.uniqueId).toBe('someuser');
      expect(res.body.followerCount).toBe(42);
      expect(tiktokScraper.getProfile).toHaveBeenCalledWith('someuser');
    });

    it('404s when profile not found', async () => {
      tiktokScraper.getProfile.mockResolvedValue({ ok: false, error: 'user_not_found' });

      const res = await request(buildApp()).get('/tiktok/profile-summary/nobody');

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('user_not_found');
    });

    it('502s (not 404) on non-not-found scraper failures', async () => {
      tiktokScraper.getProfile.mockResolvedValue({
        ok: false,
        error: 'secUid_not_found',
      });

      const res = await request(buildApp()).get('/tiktok/profile-summary/someuser');

      expect(res.status).toBe(502);
      expect(res.body.error).toBe('secUid_not_found');
    });
  });

  describe('GET /tiktok/following', () => {
    beforeEach(() => {
      mediaMeta.getAllMediaMeta.mockReturnValue({});
    });

    // Following lists use the same paid tikwmapi key as scheduled downloads.
    it('serves the saved list instead of calling tikwmapi while downloads are rate limited', async () => {
      const followingStore = require('../lib/sqliteStore');
      const blocked = {
        schedulerStore: {
          get: () => ({
            jobs: [],
            monitors: [],
            limits: { concurrency: 1, kib: 0 },
            blockedUntil: Date.now() + 600000,
          }),
          set: () => {},
        },
        schedule: () => {},
        downloadDir: '/media',
        followingStore,
      };
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        ownerUid: '5',
        users: [{ uniqueId: 'Alice', uid: '99' }],
        total: 1,
        hasMore: false,
      });
      const path = '/tiktok/following?username=ratelimited&mode=';
      const none = await request(buildApp(blocked)).get(path + 'saved');
      expect(none.status).toBe(429);
      expect(none.body.error).toBe('rate_limited');
      expect(tiktokScraper.fetchFollowingViaTikwmApi).not.toHaveBeenCalled();
      await request(buildApp({ followingStore })).get(path + 'saved');
      expect(tiktokScraper.fetchFollowingViaTikwmApi).toHaveBeenCalledTimes(1);
      const refresh = await request(buildApp(blocked)).get(path + 'refresh');
      expect(refresh.status).toBe(200);
      expect(refresh.body).toMatchObject({ cached: true, refreshFailed: true, rateLimited: true });
      expect(refresh.body.users.map((u) => u.uniqueId)).toEqual(['Alice']);
      expect(tiktokScraper.fetchFollowingViaTikwmApi).toHaveBeenCalledTimes(1);
    });

    it('serves saved accounts after restart and failed refresh without persisting Library or Vault links', async () => {
      const followingStore = require('../lib/sqliteStore');
      const vault = require('../lib/vaultStore');
      const original = vault.listPeople;
      const options = {
        followingStore,
        getPersons: () => [{ id: 'p', name: 'Private', sourceHandles: ['@alice'] }],
      };
      const path = '/tiktok/following?username=cachetest&mode=';
      tiktokScraper.fetchFollowingViaTikwmApi
        .mockResolvedValueOnce({
          ok: true,
          ownerUid: '123',
          users: [{ uniqueId: 'Alice', uid: '99' }],
          total: 1,
          hasMore: false,
        })
        .mockResolvedValue({ ok: false, error: 'private' });
      const first = await request(buildApp(options)).get(path + 'saved');
      expect(first.body.users[0].personName).toBe('Private');
      expect(JSON.stringify(followingStore.get('tiktok-following', 'cachetest'))).not.toContain(
        'Private',
      );
      try {
        vault.listPeople = () => [{ id: 'p' }];
        const restarted = buildApp(options);
        const cached = await request(restarted).get(path + 'saved');
        expect(cached.body).toMatchObject({ cached: true, source: 'TikWM', complete: true });
        expect(cached.body.users[0]).toMatchObject({
          inLibrary: false,
          personId: null,
          personName: null,
        });
        expect(tiktokScraper.fetchFollowingViaTikwmApi).toHaveBeenCalledTimes(1);
        const offline = await request(restarted).get(path + 'refresh');
        expect(offline.body).toMatchObject({
          cached: true,
          refreshFailed: true,
          observedAt: first.body.observedAt,
        });
        expect(offline.body.users).toEqual(cached.body.users);
      } finally {
        vault.listPeople = original;
      }
    });

    it('falls back to config.TIKWM_FOLLOWING_USERNAME (not a 500) when ?username= is repeated', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        users: [],
        hasMore: false,
        total: 0,
      });

      const res = await request(buildApp()).get('/tiktok/following?username=a&username=b');

      expect(res.status).toBe(200);
      expect(res.body.username).toBe('shadowwalker652');
      expect(tiktokScraper.fetchFollowingViaTikwmApi).toHaveBeenCalledWith('shadowwalker652', {
        count: undefined,
      });
    });

    it('defaults to config.TIKWM_FOLLOWING_USERNAME and passes count through', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        users: [
          {
            uid: '1',
            uniqueId: 'someuser',
            secUid: 'sec',
            nickname: 'Some User',
            avatar: null,
          },
        ],
        hasMore: false,
        total: 1,
      });

      const res = await request(buildApp()).get('/tiktok/following?count=30');

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.username).toBe('shadowwalker652');
      expect(res.body.users).toHaveLength(1);
      expect(tiktokScraper.fetchFollowingViaTikwmApi).toHaveBeenCalledWith('shadowwalker652', {
        count: 30,
      });
    });

    it('clamps ?count= to [1, 500] instead of relaying it as-is', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        users: [],
        hasMore: false,
        total: 0,
      });

      await request(buildApp()).get('/tiktok/following?count=99999');
      expect(tiktokScraper.fetchFollowingViaTikwmApi).toHaveBeenCalledWith('shadowwalker652', {
        count: 500,
      });

      await request(buildApp()).get('/tiktok/following?count=-5');
      expect(tiktokScraper.fetchFollowingViaTikwmApi).toHaveBeenCalledWith('shadowwalker652', {
        count: 1,
      });
    });

    it('flags inLibrary:true for a followed handle with downloaded media on file', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        users: [
          {
            uid: '1',
            uniqueId: 'alreadyhave',
            secUid: 'sec1',
            nickname: 'Already Have',
            avatar: null,
          },
          {
            uid: '2',
            uniqueId: 'newperson',
            secUid: 'sec2',
            nickname: 'New Person',
            avatar: null,
          },
        ],
        hasMore: false,
        total: 2,
      });
      mediaMeta.getAllMediaMeta.mockReturnValue({
        'file1.mp4': { authorHandle: '@alreadyhave' },
      });

      const res = await request(buildApp()).get('/tiktok/following');

      expect(res.body.users).toEqual([
        expect.objectContaining({
          uniqueId: 'alreadyhave',
          inLibrary: true,
          personId: null,
        }),
        expect.objectContaining({
          uniqueId: 'newperson',
          inLibrary: false,
          personId: null,
        }),
      ]);
    });

    it('matches handles case-insensitively against both sourceHandles and mediaMeta authorHandle', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        users: [
          {
            uid: '1',
            uniqueId: 'SomeUser',
            secUid: 'sec1',
            nickname: 'Some User',
            avatar: null,
          },
          {
            uid: '2',
            uniqueId: 'OtherUser',
            secUid: 'sec2',
            nickname: 'Other User',
            avatar: null,
          },
        ],
        hasMore: false,
        total: 2,
      });
      mediaMeta.getAllMediaMeta.mockReturnValue({
        'file1.mp4': { authorHandle: '@otheruser' }, // lowercase, followed handle is 'OtherUser'
      });

      const res = await request(
        buildApp({
          getPersons: () => [
            { id: 'person-1', name: 'Alice', sourceHandles: ['@someuser'] }, // lowercase, followed handle is 'SomeUser'
          ],
        }),
      ).get('/tiktok/following');

      expect(res.body.users).toEqual([
        expect.objectContaining({
          uniqueId: 'SomeUser',
          inLibrary: true,
          personId: 'person-1',
        }),
        expect.objectContaining({ uniqueId: 'OtherUser', inLibrary: true, personId: null }),
      ]);
    });

    it('prefers a matched Person record (sourceHandles) over the mediaMeta fallback, and surfaces personId/personName', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        users: [
          {
            uid: '1',
            uniqueId: 'knownperson',
            secUid: 'sec1',
            nickname: 'Known Person',
            avatar: null,
          },
        ],
        hasMore: false,
        total: 2,
      });

      const res = await request(
        buildApp({
          getPersons: () => [{ id: 'person-1', name: 'Alice', sourceHandles: ['@knownperson'] }],
        }),
      ).get('/tiktok/following');

      expect(res.body.users).toEqual([
        expect.objectContaining({
          uniqueId: 'knownperson',
          inLibrary: true,
          personId: 'person-1',
          personName: 'Alice',
        }),
      ]);
    });

    it('resolves personId via mediaUrl ownership when sourceHandles is empty (pre-existing person, no rebuild yet)', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        users: [
          {
            uid: '1',
            uniqueId: 'oldperson',
            secUid: 'sec1',
            nickname: 'Old Person',
            avatar: null,
          },
        ],
        hasMore: false,
        total: 1,
      });
      mediaMeta.getAllMediaMeta.mockReturnValue({
        'oldperson_video.mp4': { authorHandle: '@oldperson' },
      });

      const res = await request(
        buildApp({
          getPersons: () => [
            {
              id: 'person-2',
              name: 'Bob',
              sourceHandles: [], // indexed before this field existed
              mediaUrls: ['/media-files/oldperson_video.mp4'],
            },
          ],
        }),
      ).get('/tiktok/following');

      expect(res.body.users).toEqual([
        expect.objectContaining({
          uniqueId: 'oldperson',
          inLibrary: true,
          personId: 'person-2',
          personName: 'Bob',
        }),
      ]);
    });

    it('honors a ?username= override', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: true,
        users: [],
        hasMore: false,
        total: 2,
      });

      const res = await request(buildApp()).get('/tiktok/following?username=otheruser');

      expect(res.status).toBe(200);
      expect(res.body.username).toBe('otheruser');
      expect(tiktokScraper.fetchFollowingViaTikwmApi).toHaveBeenCalledWith('otheruser', {
        count: undefined,
      });
    });

    it('503s when the API key is not configured', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: false,
        error: 'tikwm_api_key_not_configured',
      });

      const res = await request(buildApp()).get('/tiktok/following');

      expect(res.status).toBe(503);
      expect(res.body.error).toBe('tikwm_api_key_not_configured');
    });

    it('502s on other scraper failures', async () => {
      tiktokScraper.fetchFollowingViaTikwmApi.mockResolvedValue({
        ok: false,
        error: 'api_error:10401:Invalid API key in request',
      });

      const res = await request(buildApp()).get('/tiktok/following');

      expect(res.status).toBe(502);
    });
  });

  describe('POST /tiktok/download-profile', () => {
    // jest.resetAllMocks() above (the outer beforeEach) wipes the
    // top-level factory mock's `() => ({})`/`() => []` default
    // implementations too, not just call history — every test needs
    // mediaMeta.getAllMediaMeta to return an object (it's always
    // destructured via Object.values) and getExcludedVideoIds to return
    // an array (always spread into a Set), so give both back their
    // defaults here; tests with existing/excluded files to check
    // against override them explicitly.
    beforeEach(() => {
      mediaMeta.getAllMediaMeta.mockReturnValue({});
      mediaMeta.getExcludedVideoIds.mockReturnValue([]);
    });

    it('503s when no downloadDir is configured', async () => {
      const res = await request(buildApp())
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });
      expect(res.status).toBe(503);
      expect(res.body.ok).toBe(false);
      expect(tiktokScraper.getProfileWithPosts).not.toHaveBeenCalled();
    });

    it('400s when username missing', async () => {
      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({});
      expect(res.status).toBe(400);
    });

    it('404s when the profile is not found', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: false,
        error: 'user_not_found',
      });

      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'nobody' });

      expect(res.status).toBe(404);
    });

    it('502s (not 404) on non-not-found scraper failures', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: false,
        error: 'fetch_failed:timeout',
      });

      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });

      expect(res.status).toBe(502);
    });

    // Real 1.5s pacing delay between downloads — same trade-off the
    // /refresh-meta tests above already make.
    it('downloads new posts, skips already-downloaded ones by video id, and fires onDownloaded per download', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }, { id: '222' }],
      });
      mediaMeta.getAllMediaMeta.mockReturnValue({
        'existing.mp4': { sourceUrl: 'https://www.tiktok.com/@someuser/video/111' },
      });
      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-2.mp4', type: 'video' }],
      });
      const onDownloaded = jest.fn();

      const res = await request(buildApp({ downloadDir: '/tmp/media', onDownloaded }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        ok: true,
        username: 'someuser',
        processed: 2,
        downloaded: 1,
        skipped: 1,
        failed: [],
      });
      // Only the new video (222) hits downloadMedia — the already-
      // downloaded one (111) is skipped without a network call.
      expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(1);
      expect(tiktokDownload.downloadMedia).toHaveBeenCalledWith(
        'https://www.tiktok.com/@someuser/video/222',
        '/tmp/media',
        expect.objectContaining({ quality: undefined }),
      );
      expect(onDownloaded).toHaveBeenCalledWith([
        { url: '/media-files/tiktok-2.mp4', type: 'video' },
      ]);
    }, 10000);

    it('skips a video whose id is on the excluded list, even though it has no mediaMeta entry (was deleted)', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }, { id: '222' }],
      });
      mediaMeta.getAllMediaMeta.mockReturnValue({}); // 111 was deleted, no meta left at all
      mediaMeta.getExcludedVideoIds.mockReturnValue(['111']);
      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-2.mp4', type: 'video' }],
      });

      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ processed: 2, downloaded: 1, skipped: 1 });
      expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(1);
      expect(tiktokDownload.downloadMedia).toHaveBeenCalledWith(
        'https://www.tiktok.com/@someuser/video/222',
        '/tmp/media',
        expect.objectContaining({ quality: undefined }),
      );
    }, 10000);

    // The upstream provider (tikwmapi.com) doesn't strictly honor a low
    // `count` — a `limit: 1` request can still come back with several
    // videos (see fetchPostsViaTikwmApi's docstring) — so this route
    // must re-slice to `limit` itself before downloading, not just
    // trust the provider to have bounded its own response.
    it('caps downloads at the requested limit even when the provider returns more videos than asked for', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }, { id: '222' }, { id: '333' }, { id: '444' }],
      });
      mediaMeta.getAllMediaMeta.mockReturnValue({});
      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-x.mp4', type: 'video' }],
      });

      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser', limit: 1 });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, processed: 1, downloaded: 1 });
      expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(1);
      expect(tiktokDownload.downloadMedia).toHaveBeenCalledWith(
        'https://www.tiktok.com/@someuser/video/111',
        '/tmp/media',
        expect.objectContaining({ quality: undefined }),
      );
    }, 10000);

    it('502s (not a masked empty success) when the profile loads but the posts fetch is what actually failed', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true, // profileResult.ok || postsResult.ok — profile alone is enough for this
        profile: { uniqueId: 'someuser' },
        videos: [],
        errors: { profile: null, posts: 'api_error:undefined' },
      });

      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });

      expect(res.status).toBe(502);
      expect(res.body).toEqual({ ok: false, error: 'api_error:undefined' });
      expect(tiktokDownload.downloadMedia).not.toHaveBeenCalled();
    });

    it('skips an already-downloaded video even when its stored sourceUrl is a different URL for the same video id', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }],
      });
      // A short link, an old handle, or just a differently-formatted
      // URL — none of these string-match the canonical
      // @someuser/video/111 this run would otherwise build, but it's
      // still the same video id.
      mediaMeta.getAllMediaMeta.mockReturnValue({
        'existing.mp4': { sourceUrl: 'https://www.tiktok.com/@old_handle/video/111' },
      });

      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ downloaded: 0, skipped: 1 });
      expect(tiktokDownload.downloadMedia).not.toHaveBeenCalled();
    });

    it('reports a per-video download failure without aborting the rest', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }],
      });
      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: false,
        error: 'no_video_url',
      });

      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });

      expect(res.status).toBe(200);
      expect(res.body.downloaded).toBe(0);
      expect(res.body.failed).toEqual([
        {
          ok: false,
          error: 'no_video_url',
          url: 'https://www.tiktok.com/@someuser/video/111',
        },
      ]);
    });

    it('reports a per-video error (not a 500) when downloadMedia throws', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }],
      });
      tiktokDownload.downloadMedia.mockRejectedValue(new Error('EACCES: permission denied'));

      const res = await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });

      expect(res.status).toBe(200);
      expect(res.body.failed).toEqual([
        {
          ok: false,
          error: 'storage_error: EACCES: permission denied',
          url: 'https://www.tiktok.com/@someuser/video/111',
        },
      ]);
    });

    it('clamps limit to [1, 300], defaulting to 100', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [],
      });

      await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser', limit: 9999 });
      expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledWith('someuser', {
        count: 300,
      });

      tiktokScraper.getProfileWithPosts.mockClear();
      await request(buildApp({ downloadDir: '/tmp/media' }))
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });
      expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledWith('someuser', {
        count: 100,
      });
    });

    it('rejects a second request while one is in progress (409), and releases the lock once it finishes', async () => {
      let resolveProfile;
      tiktokScraper.getProfileWithPosts.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProfile = resolve;
          }),
      );

      const app = buildApp({ downloadDir: '/tmp/media' });
      const firstReq = request(app).post('/tiktok/download-profile').send({ username: 'someuser' });
      firstReq.catch(() => {});
      await new Promise((resolve) => {
        const check = () => {
          if (tiktokScraper.getProfileWithPosts.mock.calls.length > 0) resolve();
          else setImmediate(check);
        };
        check();
      });

      const secondRes = await request(app)
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });
      expect(secondRes.status).toBe(409);
      expect(secondRes.body).toEqual({ ok: false, error: 'download_already_in_progress' });

      resolveProfile({ ok: true, profile: { uniqueId: 'someuser' }, videos: [] });
      const firstRes = await firstReq;
      expect(firstRes.status).toBe(200);

      tiktokScraper.getProfileWithPosts.mockResolvedValueOnce({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [],
      });
      const thirdRes = await request(app)
        .post('/tiktok/download-profile')
        .send({ username: 'someuser' });
      expect(thirdRes.status).toBe(200);
    });
  });

  describe('GET /tiktok/download-profile/status', () => {
    it('reports idle when nothing is running', async () => {
      const res = await request(buildApp()).get('/tiktok/download-profile/status');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ running: false });
    });

    // Saying "idle" while a locked Vault hides a running download made
    // Maintenance report Idle during the daily favorites run.
    it('asks for the Vault instead of reporting idle while it is locked', async () => {
      const app = buildApp({ downloadDir: '/tmp/media', canViewDownloads: () => false });
      const res = await request(app).get('/tiktok/download-profile/status');
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/unlock vault/i);
    });

    it('reports live counts while a download is in flight, then goes back to idle', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }, { id: '222' }],
      });
      mediaMeta.getAllMediaMeta.mockReturnValue({});
      let resolveFirstDownload;
      tiktokDownload.downloadMedia.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstDownload = resolve;
          }),
      );

      const app = buildApp({ downloadDir: '/tmp/media' });
      const postReq = request(app).post('/tiktok/download-profile').send({ username: 'someuser' });
      postReq.catch(() => {});
      await new Promise((resolve) => {
        const check = () => {
          if (tiktokDownload.downloadMedia.mock.calls.length > 0) resolve();
          else setImmediate(check);
        };
        check();
      });

      const midRes = await request(app).get('/tiktok/download-profile/status');
      expect(midRes.body).toMatchObject({
        running: true,
        username: 'someuser',
        total: 2,
        done: 0,
      });

      resolveFirstDownload({ ok: true, files: [] });
      await postReq;

      const afterRes = await request(app).get('/tiktok/download-profile/status');
      expect(afterRes.body).toEqual({ running: false });
    }, 10000);
  });

  describe('GET /tiktok/download-history', () => {
    beforeEach(() => {
      mediaMeta.getAllMediaMeta.mockReturnValue({});
      mediaMeta.getExcludedVideoIds.mockReturnValue([]);
    });

    it('starts empty', async () => {
      const res = await request(buildApp()).get('/tiktok/download-history');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ runs: [] });
    });

    it('records a manual /download-profile run, newest first', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }],
      });
      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
      });

      const app = buildApp({ downloadDir: '/tmp/media' });
      await request(app).post('/tiktok/download-profile').send({ username: 'someuser' });

      const res = await request(app).get('/tiktok/download-history');
      expect(res.status).toBe(200);
      expect(res.body.runs).toHaveLength(1);
      expect(res.body.runs[0]).toMatchObject({
        trigger: 'manual',
        username: 'someuser',
        ok: true,
        downloaded: 1,
        skipped: 0,
        failed: 0,
      });
      expect(res.body.runs[0].startedAt).toEqual(expect.any(String));
      expect(res.body.runs[0].finishedAt).toEqual(expect.any(String));
    });

    it('records a failed /download-profile run with its error', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: false,
        error: 'fetch_failed:timeout',
      });

      const app = buildApp({ downloadDir: '/tmp/media' });
      await request(app).post('/tiktok/download-profile').send({ username: 'someuser' });

      const res = await request(app).get('/tiktok/download-history');
      expect(res.body.runs[0]).toMatchObject({
        ok: false,
        failed: 1,
        error: 'fetch_failed:timeout',
      });
    });

    it('marks a /download-profile run unsuccessful when the profile fetch succeeds but one media download fails', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [{ id: '111' }, { id: '222' }],
      });
      tiktokDownload.downloadMedia
        .mockResolvedValueOnce({
          ok: true,
          files: [{ url: '/media-files/tiktok-1.mp4', type: 'video' }],
        })
        .mockResolvedValueOnce({ ok: false, error: 'storage_error: disk full' });

      const app = buildApp({ downloadDir: '/tmp/media' });
      await request(app).post('/tiktok/download-profile').send({ username: 'someuser' });

      const res = await request(app).get('/tiktok/download-history');
      expect(res.body.runs[0]).toMatchObject({
        ok: false,
        downloaded: 1,
        skipped: 0,
        failed: 1,
        error: 'storage_error: disk full',
      });
    }, 10000);

    it('keeps per-item attempts across routers, guards retries and rechecks exclusions', async () => {
      const historyStore = require('../lib/sqliteStore');
      let unlocked = true;
      const options = { downloadDir: '/tmp/media', historyStore, canViewDownloads: () => unlocked };
      const app = buildApp(options);
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        videos: [{ id: '11' }, { id: '22' }, { id: '33' }],
      });
      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: false,
        error: 'download_failed: https://secret',
      });
      const { body } = await request(app)
        .post('/tiktok/download-profile')
        .send({ username: 'alice', quality: 'hd' });
      const restarted = buildApp(options);
      const url = '/tiktok/downloads?profile=alice&outcome=failed&run=' + body.importJobId;
      const { body: data } = await request(restarted).get(url);
      expect(data.rows).toHaveLength(3);
      expect(JSON.stringify(data)).not.toContain('secret');
      expect(data.profiles[0].consecutiveFailures).toBe(1);
      const retry = (id) =>
        request(restarted).post('/tiktok/downloads/retry').send({ run: body.importJobId, id });
      unlocked = false;
      expect((await request(restarted).get(url)).status).toBe(403);
      expect((await request(restarted).get('/tiktok/download-history')).status).toBe(403);
      expect((await retry()).status).toBe(403);
      unlocked = true;
      mediaMeta.getAllMediaMeta.mockReturnValue({
        saved: { sourceUrl: 'https://www.tiktok.com/@alice/video/11' },
      });
      mediaMeta.getExcludedVideoIds.mockReturnValue(['22']);
      expect((await retry(data.rows[0].id)).status).toBe(200);
      expect((await retry(data.rows[0].id)).status).toBe(404);
      let finish;
      const started = new Promise((resolve) =>
        tiktokDownload.downloadMedia.mockImplementationOnce(
          (_url, _dir, options) =>
            new Promise((done) => {
              finish = done;
              resolve(options);
            }),
        ),
      );
      const pending = retry().then((r) => r.status);
      expect(await started).toMatchObject({ quality: 'hd', importJobId: body.importJobId });
      expect((await retry()).status).toBe(409);
      finish({ ok: true, files: [] });
      expect(await pending).toBe(200);
      expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(4);
      const result = (await request(restarted).get('/tiktok/downloads')).body;
      expect(result.rows.map((r) => r.reason || r.outcome)).toEqual([
        'duplicate',
        'excluded',
        'downloaded',
      ]);
      expect(result.rows[2].previous[0].outcome).toBe('failed');
      expect(result.profiles[0]).toMatchObject({
        lastSuccessAt: expect.any(String),
        consecutiveFailures: 0,
      });
      expect((await request(restarted).get(url)).body.rows).toHaveLength(0);
    }, 12000);

    it('caps history at 20 entries, dropping the oldest', async () => {
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'someuser' },
        videos: [],
      });

      const app = buildApp({ downloadDir: '/tmp/media' });
      for (let i = 0; i < 21; i++) {
        // Sequential on purpose, matching the real single-lock flow.
        await request(app)
          .post('/tiktok/download-profile')
          .send({ username: `user${i}` });
      }

      const res = await request(app).get('/tiktok/download-history');
      expect(res.body.runs).toHaveLength(20);
      // Newest first, oldest (user0) dropped.
      expect(res.body.runs[0].username).toBe('user20');
      expect(res.body.runs.map((r) => r.username)).not.toContain('user0');
    }, 15000);

    it('records a /download-favorites run against all favorited persons in one entry', async () => {
      const getPersons = () => [
        { id: 'p1', name: 'Alice', favorite: true, sourceHandles: ['alice'] },
      ];
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'alice' },
        videos: [],
      });

      const app = buildApp({ downloadDir: '/tmp/media', getPersons });
      await request(app).post('/tiktok/download-favorites').send({});

      const res = await request(app).get('/tiktok/download-history');
      expect(res.body.runs).toHaveLength(1);
      expect(res.body.runs[0]).toMatchObject({
        trigger: 'favorites',
        ok: true,
        failed: 0,
      });
    });

    it('records nested profile errors instead of undefined in favorite history', async () => {
      const getPersons = () => [
        { id: 'p1', name: '@alice', favorite: true, sourceHandles: ['alice'] },
      ];
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: false,
        errors: { profile: undefined, posts: undefined },
      });

      const app = buildApp({ downloadDir: '/tmp/media', getPersons });
      await request(app).post('/tiktok/download-favorites').send({});

      const res = await request(app).get('/tiktok/download-history');
      expect(res.body.runs[0]).toMatchObject({
        ok: false,
        failed: 1,
        error: '@alice: profile_and_posts_fetch_failed',
      });
      expect(res.body.runs[0].error).not.toContain('undefined');
    });

    it('marks a /download-favorites run unsuccessful when a favorited profile succeeds but one media download fails', async () => {
      const getPersons = () => [
        { id: 'p1', name: 'Alice', favorite: true, sourceHandles: ['alice'] },
      ];
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: 'alice' },
        videos: [{ id: '111' }],
      });
      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: false,
        error: 'storage_error: disk full',
      });

      const app = buildApp({ downloadDir: '/tmp/media', getPersons });
      await request(app).post('/tiktok/download-favorites').send({});

      const res = await request(app).get('/tiktok/download-history');
      expect(res.body.runs[0]).toMatchObject({
        trigger: 'favorites',
        ok: false,
        failed: 1,
        error: expect.stringContaining('Alice'),
      });
    });
  });

  describe('POST /tiktok/download-favorites', () => {
    beforeEach(() => {
      mediaMeta.getAllMediaMeta.mockReturnValue({});
      mediaMeta.getExcludedVideoIds.mockReturnValue([]);
    });

    it('503s when no downloadDir is configured', async () => {
      const res = await request(buildApp({ getPersons: () => [] })).post(
        '/tiktok/download-favorites',
      );
      expect(res.status).toBe(503);
      expect(tiktokScraper.getProfileWithPosts).not.toHaveBeenCalled();
    });

    it('503s when getPersons was not wired in', async () => {
      const res = await request(buildApp({ downloadDir: '/tmp/media' })).post(
        '/tiktok/download-favorites',
      );
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('favorites_download_disabled: getPersons not wired');
    });

    it('skips favorited persons with no known handle, downloads for the rest, and aggregates the totals', async () => {
      const getPersons = () => [
        { id: 'p1', name: '@alice', favorite: true, sourceHandles: ['@alice'] },
        { id: 'p2', name: 'Bob', favorite: true, sourceHandles: [] }, // no handle
        { id: 'p3', name: '@carol', favorite: false, sourceHandles: ['@carol'] }, // not favorited
        { id: 'p4', name: '@dave', favorite: true, sourceHandles: ['@dave'] },
      ];
      tiktokScraper.getProfileWithPosts.mockImplementation((username) =>
        Promise.resolve({
          ok: true,
          profile: { uniqueId: username },
          videos: [{ id: `${username}-1` }],
        }),
      );
      tiktokDownload.downloadMedia.mockResolvedValue({
        ok: true,
        files: [{ url: '/media-files/x.mp4', type: 'video' }],
      });

      const res = await request(buildApp({ downloadDir: '/tmp/media', getPersons })).post(
        '/tiktok/download-favorites',
      );

      expect(res.status).toBe(200);
      // Only the two favorited-and-handled persons (@alice, @dave) —
      // Bob (no handle) and Carol (not favorited) are skipped
      // entirely, never even reaching getProfileWithPosts.
      expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledTimes(2);
      expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledWith('@alice', {
        count: 20,
      });
      expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledWith('@dave', {
        count: 20,
      });
      expect(res.body).toMatchObject({
        ok: true,
        checked: 2,
        downloaded: 2,
        skipped: 0,
        failed: [],
      });
      expect(res.body.results.map((r) => r.personId)).toEqual(['p1', 'p4']);
    });

    it("one favorited person's failure doesn't abort the rest of the batch", async () => {
      const getPersons = () => [
        { id: 'p1', name: '@gone', favorite: true, sourceHandles: ['@gone'] },
        { id: 'p2', name: '@ok', favorite: true, sourceHandles: ['@ok'] },
      ];
      tiktokScraper.getProfileWithPosts.mockImplementation((username) =>
        username === '@gone'
          ? Promise.resolve({ ok: false, error: 'user_not_found' })
          : Promise.resolve({ ok: true, profile: { uniqueId: username }, videos: [] }),
      );

      const res = await request(buildApp({ downloadDir: '/tmp/media', getPersons })).post(
        '/tiktok/download-favorites',
      );

      expect(res.status).toBe(200);
      expect(res.body.checked).toBe(2);
      expect(res.body.failed).toHaveLength(1);
      expect(res.body.failed[0]).toMatchObject({ personId: 'p1', ok: false });
      // The second person still got a real attempt despite the first's failure.
      expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledWith('@ok', { count: 20 });
    });

    it('respects a custom limit, clamped the same way as download-profile', async () => {
      const getPersons = () => [
        { id: 'p1', name: '@alice', favorite: true, sourceHandles: ['@alice'] },
      ];
      tiktokScraper.getProfileWithPosts.mockResolvedValue({
        ok: true,
        profile: { uniqueId: '@alice' },
        videos: [],
      });

      await request(buildApp({ downloadDir: '/tmp/media', getPersons }))
        .post('/tiktok/download-favorites')
        .send({ limit: 999 });
      expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledWith('@alice', {
        count: 300, // DOWNLOAD_PROFILE_MAX_LIMIT, shared ceiling
      });
    });

    it('shares its in-progress lock with /download-profile', async () => {
      let resolveProfile;
      tiktokScraper.getProfileWithPosts.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProfile = resolve;
          }),
      );
      const getPersons = () => [
        { id: 'p1', name: '@alice', favorite: true, sourceHandles: ['@alice'] },
      ];
      const app = buildApp({ downloadDir: '/tmp/media', getPersons });

      const firstReq = request(app).post('/tiktok/download-favorites');
      firstReq.catch(() => {});
      await new Promise((resolve) => {
        const check = () => {
          if (tiktokScraper.getProfileWithPosts.mock.calls.length > 0) resolve();
          else setImmediate(check);
        };
        check();
      });

      const secondRes = await request(app)
        .post('/tiktok/download-profile')
        .send({ username: 'someone-else' });
      expect(secondRes.status).toBe(409);

      resolveProfile({ ok: true, profile: { uniqueId: '@alice' }, videos: [] });
      const firstRes = await firstReq;
      expect(firstRes.status).toBe(200);
    });
  });

  describe('POST /tiktok/refresh-meta', () => {
    // Real 1.5s delay between candidates (see REFRESH_DELAY_MS in
    // lib/tiktokRoutes.js) — same trade-off tests/faceRoutes.test.js
    // already makes for its own retry-delay coverage rather than
    // fighting fake timers against real HTTP sockets.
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
        () =>
          new Promise((resolve) => {
            resolveFirstRefresh = resolve;
          }),
      );

      const app = buildApp();
      const firstReq = request(app).post('/tiktok/refresh-meta').send({});
      // The native Fetch request helper is a lazy thenable — it doesn't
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

describe('profile scheduler integration', () => {
  beforeEach(() => jest.resetAllMocks());

  it('bounds workers and holds new triggers after a throttled transfer', async () => {
    let tick, release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const app = buildApp({
      downloadDir: '/media',
      schedulerStore: { get: () => null, set: () => {} },
      schedule: (fn) => {
        tick = fn;
      },
    });
    const post = (body) => request(app).post('/tiktok/download-monitor').send(body);
    await post({ action: 'limits', concurrency: 2, kib: 0 });
    await post({ action: 'backfill', username: 'alice' });
    tiktokScraper.getProfileWithPosts.mockResolvedValue({
      ok: true,
      videos: [{ id: '1' }, { id: '2' }, { id: '3' }],
    });
    mediaMeta.getAllMediaMeta.mockReturnValue({});
    mediaMeta.getExcludedVideoIds.mockReturnValue([]);
    tiktokDownload.downloadMedia.mockImplementation(async () => {
      await gate;
      return { ok: false, error: 'rate_limited', retryAfter: '120' };
    });
    const work = tick();
    await tick();
    expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(2);
    release();
    await work;
    expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(2);
    expect(
      (await request(app).post('/tiktok/download-profile').send({ username: 'bob' })).status,
    ).toBe(429);
    const status = (await request(app).get('/tiktok/download-monitor')).body;
    expect(status.blockedUntil).toBeGreaterThan(Date.now() + 110000);
    expect(status.jobs[0]).toMatchObject({ status: 'queued', downloaded: 0, total: 3 });
    expect(status.jobs[0].pending).toBeUndefined();
    const workspace = (await request(app).get('/tiktok/downloads')).body;
    expect(workspace.rows).toHaveLength(3);
    expect(workspace.rows.filter((row) => row.outcome === 'interrupted')).toHaveLength(1);
    expect(
      (await request(app).post('/tiktok/downloads/retry').send({ run: status.jobs[0].id })).status,
    ).toBe(429);
  });
  it('resumes a paused SQLite batch in place without repeating completed items', async () => {
    const store = require('../lib/sqliteStore');
    let tick;
    const options = {
      downloadDir: '/media',
      schedulerStore: store,
      historyStore: store,
      schedule: (fn) => {
        tick = fn;
      },
    };
    let app = buildApp(options);
    const post = (body) => request(app).post('/tiktok/download-monitor').send(body);
    const {
      body: {
        jobs: [job],
      },
    } = await post({ action: 'backfill', username: 'resumetest' });
    const { id } = job;
    tiktokScraper.getProfileWithPosts.mockResolvedValue({
      ok: true,
      videos: [{ id: '71' }, { id: '72' }],
    });
    mediaMeta.getAllMediaMeta.mockReturnValue({});
    mediaMeta.getExcludedVideoIds.mockReturnValue([]);
    tiktokDownload.downloadMedia
      .mockImplementationOnce(async () => {
        await post({ action: 'pause', id });
        return { ok: true, files: [] };
      })
      .mockResolvedValue({ ok: true, files: [] });
    await tick();
    app = buildApp(options);
    await tick();
    expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(1);
    expect((await request(app).post('/tiktok/downloads/retry').send({ run: id })).status).toBe(409);
    await post({ action: 'resume', id });
    await tick();
    expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledTimes(1);
    expect(tiktokDownload.downloadMedia.mock.calls.map((call) => call[0])).toEqual([
      'https://www.tiktok.com/@resumetest/video/71',
      'https://www.tiktok.com/@resumetest/video/72',
    ]);
    const { body } = await request(app).get('/tiktok/downloads?run=' + id);
    expect(body.rows).toHaveLength(2);
    expect(body.rows.every((row) => row.outcome === 'downloaded')).toBe(true);
    expect(body.rows.find((row) => row.videoId === '72').previous[0].outcome).toBe('interrupted');
  });

  it('guards scheduler, shared progress and history while Vault is locked', async () => {
    const app = buildApp({ downloadDir: '/media', vaultLocked: () => true });
    for (const endpoint of ['download-monitor', 'download-history', 'download-profile/status']) {
      expect((await request(app).get('/tiktok/' + endpoint)).status).toBe(403);
    }
    expect(
      (
        await request(app)
          .post('/tiktok/download-monitor')
          .send({ action: 'backfill', username: 'alice' })
      ).status,
    ).toBe(403);
  });
  it('shares the profile lock, exclusions, indexing and history with monitor jobs', async () => {
    let tick, release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const onDownloaded = jest.fn();
    const app = buildApp({
      downloadDir: '/media',
      getPersons: () => [],
      onDownloaded,
      schedulerStore: { get: () => null, set: () => {} },
      schedule: (fn) => {
        tick = fn;
      },
    });
    const post = (body) => request(app).post('/tiktok/download-monitor').send(body);
    await post({ action: 'limits', concurrency: 2, kib: 128 });
    await post({ action: 'backfill', username: 'alice' });
    tiktokScraper.getProfileWithPosts.mockResolvedValue({
      ok: true,
      videos: [{ id: '1' }, { id: '2' }, { id: '2' }, { id: '3' }],
    });
    mediaMeta.getAllMediaMeta.mockReturnValue({
      a: { sourceUrl: 'https://www.tiktok.com/@a/video/1' },
    });
    mediaMeta.getExcludedVideoIds.mockReturnValue(['3']);
    tiktokDownload.downloadMedia.mockImplementation(async () => {
      await gate;
      return { ok: true, files: ['saved'] };
    });
    const work = tick();
    // A second tick can't start another job while this one holds the lock.
    await tick();
    expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledTimes(1);
    release();
    await work;
    expect(onDownloaded).toHaveBeenCalledWith(['saved']);
    expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(1);
    expect(tiktokDownload.downloadMedia.mock.calls[0][2].bytesPerSecond).toBe(65536);
    expect((await request(app).get('/tiktok/download-history')).body.runs[0]).toMatchObject({
      trigger: 'backfill',
      downloaded: 1,
      skipped: 2,
    });
  });

  it('makes a scheduled backfill yield the lock to manual and cron downloads between posts', async () => {
    let tick, release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const app = buildApp({
      downloadDir: '/media',
      getPersons: () => [{ id: 'p1', name: 'Bob', favorite: true, sourceHandles: ['bob'] }],
      schedulerStore: { get: () => null, set: () => {} },
      schedule: (fn) => {
        tick = fn;
      },
    });
    const post = (body) => request(app).post('/tiktok/download-monitor').send(body);
    await post({ action: 'backfill', username: 'alice' });
    tiktokScraper.getProfileWithPosts.mockImplementation(async (username) => ({
      ok: true,
      videos: username === 'alice' ? [{ id: '1' }, { id: '2' }] : [{ id: '9' }],
    }));
    mediaMeta.getAllMediaMeta.mockReturnValue({});
    mediaMeta.getExcludedVideoIds.mockReturnValue([]);
    tiktokDownload.downloadMedia.mockImplementation(async (url) => {
      if (url.endsWith('/1')) await gate;
      return { ok: true, files: [] };
    });
    const work = tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(1);
    const favorites = request(app)
      .post('/tiktok/download-favorites')
      .send({})
      // then() sends the request now, while the scheduled post is in flight.
      .then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const res = await favorites;
    await work;
    expect(res.status).toBe(200);
    expect(res.body.downloaded).toBe(1);
    expect(tiktokDownload.downloadMedia.mock.calls.map((call) => call[0])).toEqual([
      'https://www.tiktok.com/@alice/video/1',
      'https://www.tiktok.com/@bob/video/9',
    ]);
    const [job] = (await request(app).get('/tiktok/download-monitor')).body.jobs;
    expect(job).toMatchObject({ status: 'queued', attempts: 0, downloaded: 1, total: 2 });
    expect(job.error).toBeUndefined();
    await tick();
    expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledTimes(2);
    expect(tiktokDownload.downloadMedia.mock.calls.at(-1)[0]).toBe(
      'https://www.tiktok.com/@alice/video/2',
    );
    expect((await request(app).get('/tiktok/download-monitor')).body.jobs).toEqual([]);
  });

  it('reports a rate limit hit by the posts a scheduled job finishes while yielding', async () => {
    let tick, release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const app = buildApp({
      downloadDir: '/media',
      schedulerStore: { get: () => null, set: () => {} },
      schedule: (fn) => {
        tick = fn;
      },
    });
    await request(app)
      .post('/tiktok/download-monitor')
      .send({ action: 'backfill', username: 'alice' });
    tiktokScraper.getProfileWithPosts.mockResolvedValue({
      ok: true,
      videos: [{ id: '1' }, { id: '2' }],
    });
    mediaMeta.getAllMediaMeta.mockReturnValue({});
    mediaMeta.getExcludedVideoIds.mockReturnValue([]);
    tiktokDownload.downloadMedia.mockImplementation(async () => {
      await gate;
      return { ok: false, error: 'rate_limited', retryAfter: '120' };
    });
    const work = tick();
    await new Promise((resolve) => setImmediate(resolve));
    const manual = request(app)
      .post('/tiktok/download-profile')
      .send({ username: 'bob' })
      // then() sends the request now, while the scheduled post is in flight.
      .then((res) => res);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const res = await manual;
    await work;
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ ok: false, error: 'rate_limited' });
    expect(tiktokDownload.downloadMedia).toHaveBeenCalledTimes(1);
    expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledTimes(1);
    expect((await request(app).get('/tiktok/downloads')).body.running).toBe(false);
  });

  it('stops listing the remaining favorites once a provider rate limits the run', async () => {
    const app = buildApp({
      downloadDir: '/media',
      getPersons: () => [
        { id: 'p1', name: 'Alice', favorite: true, sourceHandles: ['alice'] },
        { id: 'p2', name: 'Bob', favorite: true, sourceHandles: ['bob'] },
      ],
      schedulerStore: { get: () => null, set: () => {} },
      schedule: () => {},
    });
    tiktokScraper.getProfileWithPosts.mockResolvedValue({ ok: true, videos: [{ id: '1' }] });
    mediaMeta.getAllMediaMeta.mockReturnValue({});
    mediaMeta.getExcludedVideoIds.mockReturnValue([]);
    tiktokDownload.downloadMedia.mockResolvedValue({
      ok: false,
      error: 'rate_limited',
      retryAfter: '120',
    });
    const started = Date.now();
    const res = await request(app).post('/tiktok/download-favorites').send({});
    expect(res.status).toBe(200);
    expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledTimes(1);
    expect(res.body.results.map((r) => r.error)).toEqual([undefined, 'rate_limited']);
    // No 1.5 s pause before a profile that won't be listed.
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('stops its scheduler when the router is closed', () => {
    const stop = jest.fn();
    const router = createTiktokRoutes({
      downloadDir: '/media',
      schedulerStore: { get: () => null, set: () => {} },
      schedule: () => stop,
    });
    router.close();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
