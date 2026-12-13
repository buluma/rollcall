'use strict';

// Factory mock — see tests/tiktokRoutes.test.js for why (jsdom/ESM under jest).
jest.mock('../lib/tiktokProfileScraper', () => ({
  resolveUsername: jest.fn(),
  fetchPosts: jest.fn(),
}));

const tiktokScraper = require('../lib/tiktokProfileScraper');
const {
  resolveVideo,
  resolveShareUrl,
  extractHandle,
  extractVideoId,
} = require('../lib/tiktokClient');
const nativeFetch = global.fetch;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('tiktokClient.resolveVideo', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    global.fetch = jest.fn();
    // TikTok-API strategy has no video id to match against for these
    // plain (non vm./vt. short-link) test URLs, so it throws internally
    // and every test below exercises the TikWM fallback.
  });

  afterEach(() => {
    global.fetch = nativeFetch;
  });

  // Metadata refreshes (RC-75 catch-up) need one tikwm answer: the TikTok
  // API step always failed (~3.5 s) and the extra tikwm variants and
  // fallbacks only repeat the ~10 s "gone" answer for deleted posts.
  it('with metadataOnly, asks tikwm once and nothing else', async () => {
    global.fetch.mockResolvedValue(
      jsonResponse({
        data: {
          play: 'https://cdn.example/a.mp4',
          id: 'abc',
          music_info: { id: '9', title: 'Song', author: 'Band', original: false },
        },
      }),
    );
    const result = await resolveVideo('https://www.tiktok.com/@user/video/123', undefined, {
      metadataOnly: true,
    });
    expect(result.ok).toBe(true);
    expect(result.music.id).toBe('9');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(String(global.fetch.mock.calls[0][0])).toStartWith('https://tikwm.com/api/');
    expect(tiktokScraper.resolveUsername).not.toHaveBeenCalled();
  });

  it('with metadataOnly, a post tikwm cannot find fails after that one request', async () => {
    global.fetch.mockResolvedValue(
      jsonResponse({ code: -1, msg: 'Url parsing is failed! Please check url.' }),
    );
    const result = await resolveVideo('https://www.tiktok.com/@user/video/123', undefined, {
      metadataOnly: true,
    });
    expect(result).toEqual({ ok: false, error: 'all_strategies_failed' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(tiktokScraper.resolveUsername).not.toHaveBeenCalled();
  });

  // tikwm's free tier answers "Free Api Limit: 1 request/second." with
  // code -1. With a single lookup that used to count as a failed refresh.
  it('waits and retries once when tikwm says the free-tier limit was hit', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ code: -1, msg: 'Free Api Limit: 1 request/second.' }))
      .mockResolvedValueOnce(
        jsonResponse({ data: { play: 'https://cdn.example/a.mp4', id: 'abc' } }),
      );
    const started = Date.now();
    const result = await resolveVideo('https://www.tiktok.com/@user/video/123', undefined, {
      metadataOnly: true,
    });
    expect(result.ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
  });

  it('gives up after two rate-limited retries', async () => {
    global.fetch.mockImplementation(async () =>
      jsonResponse({ code: -1, msg: 'Free Api Limit: 1 request/second.' }),
    );
    const result = await resolveVideo('https://www.tiktok.com/@user/video/123', undefined, {
      metadataOnly: true,
    });
    expect(result.ok).toBe(false);
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  // Single-post downloads (the Clipboard Vault app, /resolve) keep trying the
  // other providers; only scheduled profile jobs stop and back off.
  it('tries the next provider after an HTTP 429 unless asked to stop on rate limits', async () => {
    const answers = () => {
      global.fetch.mockReset();
      global.fetch
        .mockResolvedValueOnce(jsonResponse({}, 429))
        .mockResolvedValue(jsonResponse({ data: { play: 'https://cdn.example/a.mp4', id: 'a' } }));
    };
    const url = 'https://www.tiktok.com/@user/video/123';
    answers();
    expect((await resolveVideo(url, undefined, { preferTikwm: true })).ok).toBe(true);
    answers();
    expect(
      await resolveVideo(url, undefined, { preferTikwm: true, stopOnRateLimit: true }),
    ).toMatchObject({ ok: false, error: 'rate_limited' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('moves past the tikwm free-tier limit unless asked to stop on rate limits', async () => {
    const limited = jsonResponse({ code: -1, msg: 'Free Api Limit: 1 request/second.' });
    global.fetch.mockImplementation(async () => limited.clone());
    const url = 'https://www.tiktok.com/@user/video/123';
    expect(await resolveVideo(url, undefined, { metadataOnly: true })).toEqual({
      ok: false,
      error: 'all_strategies_failed',
    });
    expect(
      await resolveVideo(url, undefined, { metadataOnly: true, stopOnRateLimit: true }),
    ).toEqual({ ok: false, error: 'rate_limited' });
  }, 15000);

  it('prefers the watermark-free "play" URL over "wmplay" from TikWM', async () => {
    global.fetch.mockResolvedValue(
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

  it('keeps the sound a TikWM video uses (RC-75)', async () => {
    global.fetch.mockResolvedValue(
      jsonResponse({
        data: {
          play: 'https://cdn.example/clean.mp4',
          id: 'abc',
          music: 'https://cdn.example/sound.mp3',
          music_info: {
            id: '7301234567890123456',
            title: 'Espresso',
            author: 'Sabrina',
            original: false,
          },
        },
      }),
    );
    const result = await resolveVideo('https://www.tiktok.com/@user/video/123');
    expect(result.music).toEqual({
      id: '7301234567890123456',
      title: 'Espresso',
      author: 'Sabrina',
      original: false,
    });
  });

  it('has no sound when TikWM gives none', async () => {
    global.fetch.mockResolvedValue(
      jsonResponse({ data: { play: 'https://cdn.example/a.mp4', id: 'abc' } }),
    );
    expect((await resolveVideo('https://www.tiktok.com/@user/video/123')).music).toBe(null);
  });

  it('falls back to hdplay when only hdplay is present (not null)', async () => {
    global.fetch.mockResolvedValue(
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
    global.fetch.mockResolvedValue(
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
    global.fetch.mockResolvedValue(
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
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('falls through to TikWM when the TikTok-API result has no matching aweme id', async () => {
    tiktokScraper.resolveUsername.mockResolvedValue({ ok: true, secUid: 'sec1' });
    tiktokScraper.fetchPosts.mockResolvedValue({
      ok: true,
      videos: [{ id: '999', videoUrl: 'https://cdn.example/wrong-video.mp4' }],
    });
    global.fetch.mockResolvedValue(
      jsonResponse({ data: { play: 'https://cdn.example/tikwm-fallback.mp4', wm: 0, id: 'abc' } }),
    );

    const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

    expect(result.ok).toBe(true);
    expect(result.videoUrl).toBe('https://cdn.example/tikwm-fallback.mp4');
    expect(result.api).toBe('TikWM');
  });

  it('falls through when a resolver responds with an HTTP error', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ error: 'upstream unavailable' }, 503))
      .mockResolvedValueOnce(
        jsonResponse({ data: { play: 'https://cdn.example/recovered.mp4', wm: 0 } }),
      );

    const result = await resolveVideo('https://www.tiktok.com/@user/video/123');

    expect(result).toMatchObject({ ok: true, videoUrl: 'https://cdn.example/recovered.mp4' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[0][1]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('sends Musicaldown form data with the existing content type', async () => {
    global.fetch
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ videoUrl: 'https://cdn.example/musicaldown.mp4' }));

    const url = 'https://www.tiktok.com/@user/video/123';
    const result = await resolveVideo(url);

    expect(result).toMatchObject({ ok: true, api: 'Musicaldown' });
    expect(global.fetch).toHaveBeenCalledTimes(5);
    const [requestUrl, options] = global.fetch.mock.calls[4];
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
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = nativeFetch;
  });

  it('follows a short-link redirect and returns the final TikTok URL', async () => {
    global.fetch
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://www.tiktok.com/next' } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await expect(resolveShareUrl('https://vt.tiktok.com/abc/')).resolves.toBe(
      'https://www.tiktok.com/next',
    );
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch).toHaveBeenNthCalledWith(
      1,
      'https://vt.tiktok.com/abc/',
      expect.objectContaining({ redirect: 'manual', signal: expect.any(AbortSignal) }),
    );
  });

  it('stops after five short-link redirects', async () => {
    global.fetch.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: '/next' } }),
    );

    await expect(resolveShareUrl('https://vt.tiktok.com/abc/')).rejects.toThrow(
      'short_link_unresolved',
    );
    expect(global.fetch).toHaveBeenCalledTimes(6);
  });
});

describe('tiktokClient.extractHandle', () => {
  it('extracts the @handle from a canonical video URL', () => {
    expect(
      extractHandle(
        'https://www.tiktok.com/@example.creator/video/7000000000000000001?is_from_webapp=1',
      ),
    ).toBe('@example.creator');
  });

  it('extracts the @handle from a canonical photo-post URL', () => {
    expect(extractHandle('https://www.tiktok.com/@example.creator/photo/123')).toBe(
      '@example.creator',
    );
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
        'https://www.tiktok.com/@example.creator/video/7000000000000000001?is_from_webapp=1',
      ),
    ).toBe('7000000000000000001');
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
    expect(extractVideoId('https://www.tiktok.com/@example.creator/photo/123')).toBe('123');
  });

  it('returns null for a short link (never resolved to its canonical form)', () => {
    expect(extractVideoId('https://vt.tiktok.com/ZSabc123/')).toBeNull();
  });

  it('returns null for an empty/undefined URL', () => {
    expect(extractVideoId('')).toBeNull();
    expect(extractVideoId(undefined)).toBeNull();
  });
});
