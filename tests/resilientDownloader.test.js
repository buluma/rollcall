'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('dns', () => ({ promises: { lookup: jest.fn() } }));

const dns = require('dns').promises;
const {
  classifyDownloadError,
  isPrivateIp,
  assertPublicUrl,
  downloadToFile,
} = require('../lib/resilientDownloader');

describe('isPrivateIp', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.0.0.5', true],
    ['172.16.0.1', true],
    ['172.31.255.255', true],
    ['172.32.0.1', false],
    ['192.168.1.1', true],
    ['169.254.169.254', true], // cloud metadata endpoint
    ['8.8.8.8', false],
    ['::1', true],
    ['fe80::1', true],
    ['fd00::1', true],
    ['2001:4860:4860::8888', false],
  ])('%s -> %s', (ip, expected) => {
    expect(isPrivateIp(ip)).toBe(expected);
  });
});

describe('classifyDownloadError', () => {
  it('maps fetch HTTP, nested DNS, and abort errors to the existing categories', () => {
    expect(classifyDownloadError({ status: 429 })).toBe('http_429');
    expect(classifyDownloadError({ cause: { code: 'ENOTFOUND' } })).toBe('dns');
    expect(classifyDownloadError({ name: 'TimeoutError' })).toBe('network');
  });
});

describe('assertPublicUrl', () => {
  beforeEach(() => jest.resetAllMocks());

  it('rejects non-http(s) protocols', async () => {
    await expect(assertPublicUrl('file:///etc/passwd')).rejects.toThrow('unsupported_protocol');
  });

  it('rejects an invalid URL', async () => {
    await expect(assertPublicUrl('not a url')).rejects.toThrow('invalid_url');
  });

  it('rejects localhost outright', async () => {
    await expect(assertPublicUrl('http://localhost/x')).rejects.toThrow('blocked_private_address');
  });

  it('rejects a literal private IP without doing a DNS lookup', async () => {
    await expect(assertPublicUrl('http://127.0.0.1/x')).rejects.toThrow('blocked_private_address');
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('allows a literal public IP without doing a DNS lookup', async () => {
    await expect(assertPublicUrl('http://8.8.8.8/x')).resolves.toBeUndefined();
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('rejects a hostname that resolves to a private address', async () => {
    dns.lookup.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    await expect(assertPublicUrl('http://metadata.internal/x')).rejects.toThrow(
      'blocked_private_address',
    );
  });

  it('allows a hostname that resolves to only public addresses', async () => {
    dns.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
    await expect(assertPublicUrl('http://cdn.example.com/x')).resolves.toBeUndefined();
  });

  it('rejects if any resolved address (of several) is private', async () => {
    dns.lookup.mockResolvedValue([
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]);
    await expect(assertPublicUrl('http://multi.example.com/x')).rejects.toThrow(
      'blocked_private_address',
    );
  });
});

describe('downloadToFile', () => {
  let outputPath;
  const nativeFetch = global.fetch;

  beforeEach(() => {
    jest.resetAllMocks();
    global.fetch = jest.fn();
    // Hostnames used below aren't literal IPs, so assertPublicUrl does a
    // real DNS lookup — default it to "resolves public" and override
    // per-test where a private address is the point of the test.
    dns.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
    outputPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dl-')), 'out.bin');
  });

  afterEach(() => {
    global.fetch = nativeFetch;
    try {
      fs.rmSync(path.dirname(outputPath), { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  function mockStreamResponse(status, { location, body = Buffer.alloc(2048, 1) } = {}) {
    const { Readable } = require('stream');
    const headers = new Headers({ 'content-type': 'application/octet-stream' });
    if (location) headers.set('location', location);
    const stream = status >= 300 && status < 400 ? null : Readable.toWeb(Readable.from([body]));
    return new Response(stream, { status, headers });
  }

  it('stops on 429 instead of trying another candidate', async () => {
    global.fetch.mockResolvedValue(
      new Response(null, { status: 429, headers: { 'retry-after': '120' } }),
    );
    await expect(
      downloadToFile(['https://cdn.example.com/a', 'https://cdn.example.com/b'], outputPath),
    ).rejects.toMatchObject({ retryAfter: '120' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('paces streamed media bytes', async () => {
    global.fetch.mockResolvedValue(mockStreamResponse(200));
    const start = Date.now();
    await downloadToFile(['https://cdn.example.com/a'], outputPath, { bytesPerSecond: 20480 });
    expect(Date.now() - start).toBeGreaterThanOrEqual(90);
  });

  it('never reaches fetch for a candidate pointing at a private address', async () => {
    await expect(
      downloadToFile([{ url: 'http://127.0.0.1:8011/secret' }], outputPath),
    ).rejects.toThrow('blocked_private_address');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('downloads successfully on the first public candidate', async () => {
    global.fetch.mockResolvedValue(mockStreamResponse(200));

    const result = await downloadToFile([{ url: 'https://cdn.example.com/video.mp4' }], outputPath);

    expect(result.ok).toBe(true);
    expect(fs.statSync(outputPath).size).toBeGreaterThan(0);
    expect(global.fetch).toHaveBeenCalledWith(
      'https://cdn.example.com/video.mp4',
      expect.objectContaining({
        method: 'get',
        redirect: 'manual',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('follows a redirect to a public host', async () => {
    global.fetch
      .mockResolvedValueOnce(
        mockStreamResponse(302, { location: 'https://cdn2.example.com/video.mp4' }),
      )
      .mockResolvedValueOnce(mockStreamResponse(200));

    const result = await downloadToFile([{ url: 'https://cdn.example.com/video.mp4' }], outputPath);

    expect(result.ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves HTTP status failures and classifies them for retries', async () => {
    global.fetch.mockResolvedValue(mockStreamResponse(403));

    await expect(
      downloadToFile([{ url: 'https://cdn.example.com/forbidden.mp4' }], outputPath),
    ).rejects.toMatchObject({ failureTypes: ['http_403'] });
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it('refuses to follow a redirect into a private address', async () => {
    global.fetch.mockResolvedValueOnce(
      mockStreamResponse(302, { location: 'http://169.254.169.254/latest/meta-data' }),
    );

    await expect(
      downloadToFile([{ url: 'https://cdn.example.com/video.mp4' }], outputPath),
    ).rejects.toThrow('blocked_private_address');
    // Only the first (public) hop should have gone out.
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('gives up after too many redirects', async () => {
    global.fetch.mockResolvedValue(
      mockStreamResponse(302, { location: 'https://cdn.example.com/next' }),
    );

    await expect(
      downloadToFile([{ url: 'https://cdn.example.com/video.mp4', maxRedirects: 2 }], outputPath),
    ).rejects.toThrow('too_many_redirects');
  });

  it('falls through to the next candidate when one fails', async () => {
    global.fetch
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(mockStreamResponse(200));

    const result = await downloadToFile(
      [{ url: 'https://bad.example.com/video.mp4' }, { url: 'https://good.example.com/video.mp4' }],
      outputPath,
    );

    expect(result.ok).toBe(true);
    expect(result.url).toBe('https://good.example.com/video.mp4');
  });
});
