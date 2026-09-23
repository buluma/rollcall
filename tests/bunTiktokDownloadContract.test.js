'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
jest.mock('../lib/tiktokClient', () => ({
  resolveVideo: jest.fn(),
  resolveShareUrl: jest.fn(),
  extractHandle: jest.fn(),
}));
jest.mock('../lib/tiktokProfileScraper', () => ({}));
jest.mock('../lib/resilientDownloader', () => ({ downloadToFile: jest.fn() }));
jest.mock('../lib/mediaMeta', () => ({
  downloadThumb: jest.fn(async () => null),
  setMediaMeta: jest.fn(),
}));
const { createBunRouter } = require('../lib/bunRouter');
const { createTiktokRoutes } = require('../lib/tiktokRoutes');
const tiktokClient = require('../lib/tiktokClient');
const { downloadToFile } = require('../lib/resilientDownloader');

describe('Bun and Express TikTok download route contract', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-tiktok-download-contract-'));
    tiktokClient.resolveVideo.mockResolvedValue({
      ok: true,
      videoCandidates: [{ url: 'https://cdn.example.invalid/fixture.mp4' }],
    });
    tiktokClient.resolveShareUrl.mockImplementation(async (url) => url);
    tiktokClient.extractHandle.mockReturnValue('@target');
    downloadToFile.mockImplementation(async (_candidates, outputPath) => {
      fs.writeFileSync(outputPath, Buffer.alloc(4096, 0x5a));
      return { ok: true };
    });
  });

  afterEach(() => {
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
      request(expressApp).post('/tiktok/download').send(body),
      bunRouter.dispatch(
        new Request('http://localhost/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      ),
    ]);
    const bunBody = await bunResponse.json();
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
    expect(downloadToFile).toHaveBeenCalledTimes(2);
    expect(tiktokClient.resolveVideo).toHaveBeenCalledTimes(2);
    expect(tiktokClient.resolveVideo).toHaveBeenCalledWith(body.url, 'hd');
    expect(downloadToFile.mock.calls.map((call) => call[1])).toEqual(
      expect.arrayContaining([
        expect.stringContaining(path.join(root, 'express')),
        expect.stringContaining(path.join(root, 'bun')),
      ]),
    );
    expect(downloadToFile).toHaveBeenCalledWith(
      [{ url: 'https://cdn.example.invalid/fixture.mp4' }],
      expect.any(String),
    );
  });
});
