import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import process from 'node:process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dns = require('dns').promises;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
jest.spyOn(dns, 'lookup');
const {
  classifyDownloadError,
  isPrivateIp,
  assertPublicUrl,
  downloadToFile,
} = require('../lib/resilientDownloader');

afterAll(() => jest.restoreAllMocks());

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
    ['::ffff:7f00:1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:a9fe:a9fe', true],
    ['::ffff:808:808', false],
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
  beforeEach(() => dns.lookup.mockReset());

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

  it('rejects an IPv4-mapped private address returned by DNS', async () => {
    dns.lookup.mockResolvedValue([{ address: '::ffff:7f00:1', family: 6 }]);
    await expect(assertPublicUrl('https://mapped.example.com/')).rejects.toThrow(
      'blocked_private_address',
    );
  });

  it('rejects IPv4-mapped IPv6 URLs before opening a socket', async () => {
    await expect(assertPublicUrl('http://[::ffff:7f00:1]/')).rejects.toThrow(
      'blocked_private_address',
    );
    expect(dns.lookup).not.toHaveBeenCalled();
  });
});

describe('downloadToFile', () => {
  let outputPath;
  let requestMock;
  let mockResponses;
  let previousMockResponse;

  beforeEach(() => {
    dns.lookup.mockReset();
    requestMock = jest.fn((url, options, callback) => {
      const spec = mockResponses.shift() ||
        previousMockResponse || { status: 200, body: Buffer.alloc(2048, 1) };
      previousMockResponse = spec;
      const request = new EventEmitter();
      request.end = () => {
        process.nextTick(() => {
          if (spec.error) return request.emit('error', spec.error);
          const response = new PassThrough();
          response.statusCode = spec.status;
          response.headers = { ...(spec.location ? { location: spec.location } : {}) };
          callback(response);
          if (spec.body) response.end(spec.body);
          else if (![301, 302, 303, 307, 308].includes(spec.status)) response.end();
        });
      };
      request.destroy = (error) => error && process.nextTick(() => request.emit('error', error));
      return request;
    });
    http.request = requestMock;
    https.request = requestMock;
    // Hostnames used below aren't literal IPs, so assertPublicUrl does a
    // real DNS lookup — default it to "resolves public" and override
    // per-test where a private address is the point of the test.
    dns.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
    outputPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fpi-dl-')), 'out.bin');
  });

  afterEach(() => {
    http.request = originalHttpRequest;
    https.request = originalHttpsRequest;
    try {
      fs.rmSync(path.dirname(outputPath), { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  function queueResponses(...responses) {
    mockResponses = responses.map((response) => ({
      status: 200,
      body: Buffer.alloc(2048, 1),
      ...response,
    }));
    previousMockResponse = null;
  }

  it('never reaches the network for a candidate pointing at a private address', async () => {
    await expect(
      downloadToFile([{ url: 'http://127.0.0.1:8011/secret' }], outputPath),
    ).rejects.toThrow('blocked_private_address');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('downloads successfully on the first public candidate', async () => {
    queueResponses({ status: 200 });

    const result = await downloadToFile([{ url: 'https://cdn.example.com/video.mp4' }], outputPath);

    expect(result.ok).toBe(true);
    expect(fs.statSync(outputPath).size).toBeGreaterThan(0);
    expect(requestMock).toHaveBeenCalledTimes(1);
    const [url, requestOptions] = requestMock.mock.calls[0];
    expect(url.toString()).toBe('https://cdn.example.com/video.mp4');
    expect(requestOptions.method).toBe('get');
    expect(requestOptions.servername).toBe('cdn.example.com');
    await expect(
      new Promise((resolve, reject) =>
        requestOptions.lookup('cdn.example.com', {}, (error, address, family) =>
          error ? reject(error) : resolve({ address, family }),
        ),
      ),
    ).resolves.toEqual({ address: '8.8.8.8', family: 4 });
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect to a public host', async () => {
    queueResponses(
      { status: 302, location: 'https://cdn2.example.com/video.mp4' },
      { status: 200 },
    );

    const result = await downloadToFile([{ url: 'https://cdn.example.com/video.mp4' }], outputPath);

    expect(result.ok).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(dns.lookup).toHaveBeenCalledTimes(2);
  });

  it('preserves HTTP status failures and classifies them for retries', async () => {
    queueResponses({ status: 403 });

    await expect(
      downloadToFile([{ url: 'https://cdn.example.com/forbidden.mp4' }], outputPath),
    ).rejects.toMatchObject({ failureTypes: ['http_403'] });
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it('refuses to follow a redirect into a private address', async () => {
    queueResponses({ status: 302, location: 'http://169.254.169.254/latest/meta-data' });

    await expect(
      downloadToFile([{ url: 'https://cdn.example.com/video.mp4' }], outputPath),
    ).rejects.toThrow('blocked_private_address');
    // Only the first (public) hop should have gone out.
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after too many redirects', async () => {
    queueResponses({ status: 302, location: 'https://cdn.example.com/next' });

    await expect(
      downloadToFile([{ url: 'https://cdn.example.com/video.mp4', maxRedirects: 2 }], outputPath),
    ).rejects.toThrow('too_many_redirects');
  });

  it('falls through to the next candidate when one fails', async () => {
    queueResponses({ error: new Error('network down') }, { status: 200 });

    const result = await downloadToFile(
      [{ url: 'https://bad.example.com/video.mp4' }, { url: 'https://good.example.com/video.mp4' }],
      outputPath,
    );

    expect(result.ok).toBe(true);
    expect(result.url).toBe('https://good.example.com/video.mp4');
  });
});
