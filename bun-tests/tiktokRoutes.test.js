import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const require = createRequire(import.meta.url);
const request = require('../tests/helpers/nativeFetchRequest');

const clientMock = {
  resolveVideo: mock(),
  // Real pure helper retained so already-downloaded ID checks use the same
  // URL parsing contract as production.
  extractVideoId: (url) => (url || '').match(/\/video\/(\d+)/)?.[1] || null,
};
const scraperMock = {
  getProfileWithPosts: mock(),
  getProfile: mock(),
  fetchFollowingViaTikwmApi: mock(),
};
const downloadMock = { downloadMedia: mock(), refreshMeta: mock() };
const mediaMetaMock = {
  getRefreshCandidates: mock(),
  getAllMediaMeta: mock(),
  getExcludedVideoIds: mock(),
};
mock.module('../lib/tiktokClient', () => clientMock);
mock.module('../lib/tiktokProfileScraper', () => scraperMock);
mock.module('../lib/tiktokDownload', () => downloadMock);
mock.module('../lib/mediaMeta', () => mediaMetaMock);
mock.module('../lib/vaultStore', () => ({ list: () => [], listPeople: () => [] }));

const tiktokClient = clientMock;
const tiktokScraper = scraperMock;
const tiktokDownload = downloadMock;
const mediaMeta = mediaMetaMock;
const { createTiktokRoutes } = require('../lib/tiktokRoutes');

function resetMocks() {
  for (const fn of [
    tiktokClient.resolveVideo,
    tiktokScraper.getProfileWithPosts,
    tiktokScraper.getProfile,
    tiktokScraper.fetchFollowingViaTikwmApi,
    tiktokDownload.downloadMedia,
    tiktokDownload.refreshMeta,
    mediaMeta.getRefreshCandidates,
    mediaMeta.getAllMediaMeta,
    mediaMeta.getExcludedVideoIds,
  ]) {
    fn.mockReset();
  }
  mediaMeta.getRefreshCandidates.mockReturnValue([]);
  mediaMeta.getAllMediaMeta.mockReturnValue({});
  mediaMeta.getExcludedVideoIds.mockReturnValue([]);
}

function buildApp(options) {
  const app = express();
  app.use(express.json());
  app.use('/tiktok', createTiktokRoutes(options));
  return app;
}

describe('tiktokRoutes', () => {
  beforeEach(() => {
    resetMocks();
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
      const onDownloaded = mock();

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
      const onDownloaded = mock();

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
      const onDownloaded = mock(() => {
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
    it('pages the configured export and cross-references it without a metered lookup', async () => {
      const config = require('../lib/config');
      const previous = config.TIKTOK_FOLLOWING_EXPORT;
      const dir = mkdtempSync(join(tmpdir(), 'rollcall-following-route-'));
      config.TIKTOK_FOLLOWING_EXPORT = join(dir, 'following.json');
      try {
        writeFileSync(config.TIKTOK_FOLLOWING_EXPORT, JSON.stringify(['Creator', 'Other']));
        mediaMeta.getAllMediaMeta.mockReturnValue({ 'clip.mp4': { authorHandle: '@creator' } });
        const res = await request(buildApp()).get('/tiktok/following?count=1');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          ok: true,
          users: [{ uniqueId: 'Creator', inLibrary: true }],
          total: 2,
          hasMore: true,
        });
        expect(tiktokScraper.fetchFollowingViaTikwmApi).not.toHaveBeenCalled();
      } finally {
        config.TIKTOK_FOLLOWING_EXPORT = previous;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    beforeEach(() => {
      mediaMeta.getAllMediaMeta.mockReturnValue({});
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
    // resetMocks() above (the outer beforeEach) wipes the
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
      const onDownloaded = mock();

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

    it('raises the ceiling to 1000 when yt-dlp lists posts', async () => {
      const config = require('../lib/config');
      const previous = config.TIKTOK_YTDLP_PATH;
      config.TIKTOK_YTDLP_PATH = '/opt/yt-dlp';
      try {
        tiktokScraper.getProfileWithPosts.mockResolvedValue({
          ok: true,
          profile: { uniqueId: 'someuser' },
          videos: [],
        });
        await request(buildApp({ downloadDir: '/tmp/media' }))
          .post('/tiktok/download-profile')
          .send({ username: 'someuser', limit: 9999 });
        expect(tiktokScraper.getProfileWithPosts).toHaveBeenCalledWith('someuser', {
          count: 1000,
        });
      } finally {
        config.TIKTOK_YTDLP_PATH = previous;
      }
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

    describe('auto-unfavorite of missing accounts', () => {
      // One app per test, reused across its runs, so the default
      // in-memory miss counter carries over the way the cron's runs do.
      function missingAccountApp(errorsByHandle, options = {}) {
        const unfavoritePerson = mock();
        const getPersons = () =>
          Object.keys(errorsByHandle).map((handle) => ({
            id: `id-${handle}`,
            name: handle,
            favorite: true,
            sourceHandles: [handle],
          }));
        tiktokScraper.getProfileWithPosts.mockImplementation((handle) => {
          const error = errorsByHandle[handle];
          return Promise.resolve(
            error ? { ok: false, error } : { ok: true, profile: { uniqueId: handle }, videos: [] },
          );
        });
        const app = buildApp({
          downloadDir: '/tmp/media',
          getPersons,
          unfavoritePerson,
          ...options,
        });
        const run = () => request(app).post('/tiktok/download-favorites');
        return { run, unfavoritePerson };
      }

      it('unfavorites an account on its second missing run in a row, not its first', async () => {
        const { run, unfavoritePerson } = missingAccountApp({
          '@deleted': 'user_not_found',
          '@renamed': 'secUid_not_found',
        });

        const first = await run();
        expect(first.body.unfavorited).toEqual([]);
        expect(unfavoritePerson).not.toHaveBeenCalled();

        const second = await run();
        expect(second.body.unfavorited).toEqual([
          { personId: 'id-@deleted', name: '@deleted', error: 'user_not_found' },
          { personId: 'id-@renamed', name: '@renamed', error: 'secUid_not_found' },
        ]);
        expect(unfavoritePerson.mock.calls).toEqual([['id-@deleted'], ['id-@renamed']]);
      });

      it('a run that resolves the account resets its count', async () => {
        const errors = { '@flaky': 'secUid_not_found' };
        const { run, unfavoritePerson } = missingAccountApp(errors);

        await run();
        errors['@flaky'] = null;
        await run();
        errors['@flaky'] = 'secUid_not_found';
        const third = await run();

        expect(third.body.unfavorited).toEqual([]);
        expect(unfavoritePerson).not.toHaveBeenCalled();
      });

      it('network errors neither count as a miss nor reset the count', async () => {
        const errors = { '@x': 'user_not_found' };
        const { run, unfavoritePerson } = missingAccountApp(errors);

        await run();
        errors['@x'] = 'browser_fetch_failed:goto: net::ERR_SSL_PROTOCOL_ERROR';
        await run();
        await run();
        expect(unfavoritePerson).not.toHaveBeenCalled();

        errors['@x'] = 'user_not_found';
        const fourth = await run();
        expect(fourth.body.unfavorited).toHaveLength(1);
        expect(unfavoritePerson).toHaveBeenCalledWith('id-@x');
      });

      it('uses the injected store for the count', async () => {
        const counts = new Map([['id-@gone', 1]]);
        const missingAccountStore = {
          get: (id) => counts.get(id) || 0,
          set: (id, count) => counts.set(id, count),
          clear: (id) => counts.delete(id),
        };
        const { run, unfavoritePerson } = missingAccountApp(
          { '@gone': 'user_not_found' },
          { missingAccountStore },
        );

        await run();
        expect(unfavoritePerson).toHaveBeenCalledWith('id-@gone');
        expect(counts.has('id-@gone')).toBe(false);
      });

      // Real 1.5s pacing between profiles, hence the longer timeout.
      it('a run where three or more accounts go missing at once neither counts nor resets misses', async () => {
        const errors = { '@a': 'user_not_found', '@b': null, '@c': null };
        const { run, unfavoritePerson } = missingAccountApp(errors);

        const first = await run(); // @a's first miss
        expect(first.body.missingAccountsIgnored).toBe(false);

        errors['@b'] = 'secUid_not_found';
        errors['@c'] = 'secUid_not_found';
        const second = await run(); // scraper blip: all three
        const third = await run();
        expect(second.body.missingAccountsIgnored).toBe(true);
        expect(third.body.missingAccountsIgnored).toBe(true);
        expect(third.body.unfavorited).toEqual([]);
        expect(unfavoritePerson).not.toHaveBeenCalled();

        // The blips left @b and @c with no strike and @a with its one.
        errors['@b'] = null;
        errors['@c'] = null;
        const fourth = await run();
        expect(fourth.body.unfavorited).toEqual([
          { personId: 'id-@a', name: '@a', error: 'user_not_found' },
        ]);
        expect(unfavoritePerson.mock.calls).toEqual([['id-@a']]);
      }, 20000);

      it('only reports missing accounts when unfavoritePerson is not wired', async () => {
        const getPersons = () => [
          { id: 'p1', name: '@gone', favorite: true, sourceHandles: ['@gone'] },
        ];
        tiktokScraper.getProfileWithPosts.mockResolvedValue({ ok: false, error: 'user_not_found' });
        const app = buildApp({ downloadDir: '/tmp/media', getPersons });

        await request(app).post('/tiktok/download-favorites');
        const second = await request(app).post('/tiktok/download-favorites');
        expect(second.body.unfavorited).toEqual([]);
        expect(second.body.failed).toHaveLength(1);
      });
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
