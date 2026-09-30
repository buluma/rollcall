'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const express = require('express');
jest.mock('dns', () => ({ promises: { lookup: jest.fn() } }));
jest.mock('../lib/tiktokClient', () => ({
  resolveVideo: jest.fn(),
  resolveShareUrl: jest.fn(),
  extractHandle: jest.fn(),
}));
jest.mock('../lib/tiktokProfileScraper', () => ({}));
jest.mock('../lib/mediaMeta', () => ({
  downloadThumb: jest.fn(async () => null),
  setMediaMeta: jest.fn(),
  recordImport: jest.fn(),
}));
const { createBunRouter } = require('../lib/bunRouter');
const { createTiktokRoutes } = require('../lib/tiktokRoutes');
const dns = require('dns').promises;
const tiktokClient = require('../lib/tiktokClient');

async function withExpressServer(app, run) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const { port } = server.address();
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

describe('Bun and Express TikTok download route contract', () => {
  let root;
  const nativeFetch = global.fetch;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-tiktok-download-contract-'));
    dns.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
    global.fetch = jest.fn(
      async () =>
        new Response(Readable.toWeb(Readable.from([Buffer.alloc(4096, 0x5a)])), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        }),
    );
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoCandidates: [{ url: 'https://cdn.example.invalid/fixture.mp4' }],
    });
    tiktokClient.resolveShareUrl.mockImplementation(async (url) => url);
    tiktokClient.extractHandle.mockReturnValue('@target');
  });

  afterEach(() => {
    global.fetch = nativeFetch;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('returns the same successful transfer result and queues its file', async () => {
    const mediaBytes = Buffer.alloc(4096, 0x5a);
    const callbackResults = { express: [], bun: [] };
    const makeOptions = (runtime) => ({
      downloadDir: path.join(root, runtime),
      onDownloaded: (files) => callbackResults[runtime].push(...files),
    });
    const expressApp = express();
    expressApp.use(express.json());
    expressApp.use('/tiktok', createTiktokRoutes(makeOptions('express')));
    const bunRouter = createTiktokRoutes({
      ...makeOptions('bun'),
      routerFactory: createBunRouter,
    });
    const body = {
      url: 'https://www.tiktok.com/@target/video/1234567890',
      quality: 'hd',
    };

    const [expressResponse, bunResponse] = await Promise.all([
      withExpressServer(expressApp, async (baseUrl) => {
        const response = await nativeFetch(`${baseUrl}/tiktok/download`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      }),
      bunRouter.dispatch(
        new Request('http://localhost/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      ),
    ]);
    const bunBody = await bunResponse.json();
    expect(expressResponse.body).toMatchObject({ ok: true });
    expect(bunBody).toMatchObject({ ok: true });
    const normalizeBody = (value) =>
      JSON.parse(
        JSON.stringify(value).replace(/tiktok-\d+-[a-f0-9]+\.mp4/g, 'tiktok-<generated>.mp4'),
      );

    expect({ status: expressResponse.status, body: normalizeBody(expressResponse.body) }).toEqual({
      status: bunResponse.status,
      body: normalizeBody(bunBody),
    });
    expect(normalizeBody(callbackResults.bun)).toEqual(normalizeBody(callbackResults.express));
    for (const runtime of ['express', 'bun']) {
      const files = fs.readdirSync(path.join(root, runtime));
      expect(files).toHaveLength(1);
      expect(fs.readFileSync(path.join(root, runtime, files[0]))).toEqual(mediaBytes);
    }
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(tiktokClient.resolveVideo).toHaveBeenCalledTimes(2);
    expect(tiktokClient.resolveVideo).toHaveBeenCalledWith(body.url, 'hd');
    expect(dns.lookup).toHaveBeenCalledTimes(2);
    expect(dns.lookup).toHaveBeenCalledWith('cdn.example.invalid', { all: true });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://cdn.example.invalid/fixture.mp4',
      expect.objectContaining({
        method: 'get',
        redirect: 'manual',
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({ Accept: '*/*' }),
      }),
    );
  });
});
