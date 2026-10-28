import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AbortSignal, Response } = globalThis;
const scraperMocks = {
  resolveUsername: jest.fn(),
  fetchPosts: jest.fn(),
};
mock.module(require.resolve('../lib/tiktokProfileScraper'), () => scraperMocks);
const downloaderMocks = { requestValidatedUrl: jest.fn() };
mock.module(require.resolve('../lib/resilientDownloader'), () => downloaderMocks);

const tiktokScraper = require('../lib/tiktokProfileScraper');
const { requestValidatedUrl } = require('../lib/resilientDownloader');
const {
  resolveVideo,
  resolveShareUrl,
  extractHandle,
  extractVideoId,
} = require('../lib/tiktokClient');
const nativeFetch = globalThis.fetch;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('tiktokClient.resolveVideo', () => {
  beforeEach(() => {
    tiktokScraper.resolveUsername.mockReset();
    tiktokScraper.fetchPosts.mockReset();
    globalThis.fetch = jest.fn();
    // TikTok-API strategy has no video id to match against for these
    // plain (non vm./vt. short-link) test URLs, so it throws internally
    // and every test below exercises the TikWM fallback.
  });

  afterEach(() => {
    globalThis.fetch = nativeFetch;
  });

  it('prefers the watermark-free "play" URL over "wmplay" from TikWM', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({
        data: {
          play: 'https://cdn.example/clean.mp4',
          wmplay: 'https://cdn.example/watermarked.mp4',
          wm: 1,
          id: 'abc',
        },
      }),
    );

    const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

    expect(result.ok).toBe(true);
    expect(result.videoUrl).toBe('https://cdn.example/clean.mp4');
  });

  it('falls back to hdplay when only hdplay is present (not null)', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({
        data: {
          hdplay: 'https://cdn.example/hd.mp4',
          wm: 0,
          id: 'abc',
        },
      }),
    );

    const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

    expect(result.ok).toBe(true);
    expect(result.videoUrl).toBe('https://cdn.example/hd.mp4');
  });

  it('only uses wmplay as a last resort when play/hdplay are absent', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({
        data: {
          wmplay: 'https://cdn.example/watermarked-only.mp4',
          wm: 1,
          id: 'abc',
        },
      }),
    );

    const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

    expect(result.ok).toBe(true);
    expect(result.videoUrl).toBe('https://cdn.example/watermarked-only.mp4');
  });

  it('does not clobber an hd quality pick with wmplay afterward', async () => {
    globalThis.fetch.mockResolvedValue(
      jsonResponse({
        data: {
          play: 'https://cdn.example/sd.mp4',
          hdplay: 'https://cdn.example/hd.mp4',
          wmplay: 'https://cdn.example/watermarked.mp4',
          wm: 1,
          id: 'abc',
        },
      }),
    );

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
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('falls through to TikWM when the TikTok-API result has no matching aweme id', async () => {
    tiktokScraper.resolveUsername.mockResolvedValue({ ok: true, secUid: 'sec1' });
    tiktokScraper.fetchPosts.mockResolvedValue({
      ok: true,
      videos: [{ id: '999', videoUrl: 'https://cdn.example/wrong-video.mp4' }],
    });
    globalThis.fetch.mockResolvedValue(
      jsonResponse({ data: { play: 'https://cdn.example/tikwm-fallback.mp4', wm: 0, id: 'abc' } }),
    );

    const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

    expect(result.ok).toBe(true);
    expect(result.videoUrl).toBe('https://cdn.example/tikwm-fallback.mp4');
    expect(result.api).toBe('TikWM');
  });

  it('falls through when a resolver responds with an HTTP error', async () => {
    globalThis.fetch
      .mockResolvedValueOnce(jsonResponse({ error: 'upstream unavailable' }, 503))
      .mockResolvedValueOnce(
        jsonResponse({ data: { play: 'https://cdn.example/recovered.mp4', wm: 0 } }),
      );

    const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

    expect(result).toMatchObject({ ok: true, videoUrl: 'https://cdn.example/recovered.mp4' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(globalThis.fetch.mock.calls[0][1]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('sends Musicaldown form data with the existing content type', async () => {
    globalThis.fetch
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ videoUrl: 'https://cdn.example/musicaldown.mp4' }));

    const url = 'https://www.tiktok.com/@user/video/123';
    const result = await resolveVideo(url);

    expect(result).toMatchObject({ ok: true, api: 'Musicaldown' });
    expect(globalThis.fetch).toHaveBeenCalledTimes(5);
    const [requestUrl, options] = globalThis.fetch.mock.calls[4];
    expect(requestUrl).toBe('https://api.musicaldown.com/download');
    expect(options).toEqual(
      expect.objectContaining({
        method: 'POST',
        body: `url=${encodeURIComponent(url)}`,
        headers: expect.objectContaining({
          'Content-Type': 'application/x-www-form-urlencoded',
        }),
      }),
    );
  });
});

describe('tiktokClient.resolveShareUrl', () => {
  beforeEach(() => {
    globalThis.fetch = jest.fn();
    requestValidatedUrl.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = nativeFetch;
  });

  it('follows a short-link redirect and returns the final TikTok URL', async () => {
    requestValidatedUrl
      .mockResolvedValueOnce({
        statusCode: 302,
        headers: { location: 'https://www.tiktok.com/next' },
        destroy: jest.fn(),
      })
      .mockResolvedValueOnce({ statusCode: 200, headers: {}, destroy: jest.fn() });

    await expect(resolveShareUrl('https://vt.tiktok.com/abc/')).resolves.toBe(
      'https://www.tiktok.com/next',
    );
    expect(requestValidatedUrl).toHaveBeenCalledTimes(2);
    expect(requestValidatedUrl).toHaveBeenNthCalledWith(
      1,
      'https://vt.tiktok.com/abc/',
      expect.objectContaining({ headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 15000 }),
    );
  });

  it('stops after five short-link redirects', async () => {
    requestValidatedUrl.mockResolvedValue({
      statusCode: 302,
      headers: { location: '/next' },
      destroy: jest.fn(),
    });

    await expect(resolveShareUrl('https://vt.tiktok.com/abc/')).rejects.toThrow(
      'short_link_unresolved',
    );
    expect(requestValidatedUrl).toHaveBeenCalledTimes(6);
  });

  it.each(['http://127.0.0.1/private', 'file:///etc/passwd', 'https://www.tiktok.com.evil.test/'])(
    'rejects an unsafe short-link redirect to %s before requesting it',
    async (location) => {
      requestValidatedUrl.mockResolvedValue({
        statusCode: 302,
        headers: { location },
        destroy: jest.fn(),
      });
      await expect(resolveShareUrl('https://vt.tiktok.com/abc/')).rejects.toThrow(
        'unsafe_short_link_redirect',
      );
      expect(requestValidatedUrl).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects unsafe input schemes before requesting a short link', async () => {
    await expect(resolveShareUrl('file:///etc/passwd')).rejects.toThrow('unsupported_protocol');
    expect(requestValidatedUrl).not.toHaveBeenCalled();
  });

  it('preserves normal HTTP(S) share URLs without following redirects', async () => {
    await expect(resolveShareUrl('https://www.tiktok.com/@person/video/123')).resolves.toBe(
      'https://www.tiktok.com/@person/video/123',
    );
    expect(requestValidatedUrl).not.toHaveBeenCalled();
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
