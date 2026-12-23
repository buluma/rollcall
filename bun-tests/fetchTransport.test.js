import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { URL } from 'node:url';
import { get, post } from '../lib/fetchTransport.js';

const { AbortSignal, DOMException, Response } = globalThis;

describe('fetchTransport under bun:test', () => {
  const nativeFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = jest.fn();
  });

  afterEach(() => {
    globalThis.fetch = nativeFetch;
  });

  test('serializes query params, parses JSON, and attaches a timeout signal', async () => {
    globalThis.fetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(
      get('https://api.example.test/posts?existing=1', {
        params: { unique_id: 'some.user', cursor: 0, unused: null },
        headers: { 'x-test': 'value' },
        timeout: 15000,
      }),
    ).resolves.toMatchObject({ data: { ok: true }, status: 200 });

    const [url, options] = globalThis.fetch.mock.calls[0];
    const parsed = new URL(url);
    expect(parsed.searchParams.get('existing')).toBe('1');
    expect(parsed.searchParams.get('unique_id')).toBe('some.user');
    expect(parsed.searchParams.get('cursor')).toBe('0');
    expect(parsed.searchParams.has('unused')).toBe(false);
    expect(options.method).toBe('GET');
    expect(options.redirect).toBe('follow');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    // Without this Bun drops a silent request after 300 s, however long `timeout` is.
    expect(options.timeout).toBe(false);
    expect(options.headers.get('accept')).toBe('application/json, text/plain, */*');
    expect(options.headers.get('x-test')).toBe('value');
  });

  test('JSON encodes POST bodies and sets content type when absent', async () => {
    globalThis.fetch.mockResolvedValue(new Response('{"status_code":0}', { status: 200 }));

    await expect(
      post('https://api.example.test/profile', { user_id: 'sec-id', count: 3 }, { timeout: 5000 }),
    ).resolves.toMatchObject({ data: { status_code: 0 } });

    const [, options] = globalThis.fetch.mock.calls[0];
    expect(options.method).toBe('POST');
    expect(options.body).toBe('{"user_id":"sec-id","count":3}');
    expect(options.headers.get('content-type')).toBe('application/json');
  });

  test('rejects non-success statuses with an Axios-compatible response shape', async () => {
    globalThis.fetch.mockResolvedValue(
      new Response('{"error":"rate limited"}', {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(get('https://api.example.test/posts')).rejects.toMatchObject({
      message: 'Request failed with status code 429',
      response: { status: 429, data: { error: 'rate limited' } },
    });
  });

  test('maps fetch timeouts to the previous timeout message and code', async () => {
    globalThis.fetch.mockRejectedValue(new DOMException('operation timed out', 'TimeoutError'));

    await expect(get('https://api.example.test/posts', { timeout: 1200 })).rejects.toMatchObject({
      message: 'timeout of 1200ms exceeded',
      code: 'ECONNABORTED',
    });
  });
});
