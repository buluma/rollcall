'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
jest.mock('../lib/tiktokClient', () => ({ resolveVideo: jest.fn() }));
jest.mock('../lib/tiktokProfileScraper', () => ({}));
jest.mock('../lib/tiktokDownload', () => ({ downloadMedia: jest.fn() }));
const { createBunRouter } = require('../lib/bunRouter');
const { createTiktokRoutes } = require('../lib/tiktokRoutes');

describe('Bun and Express TikTok download route contract', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-tiktok-download-contract-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('returns the same successful transfer result and queues its file', async () => {
    const mediaBytes = Buffer.alloc(4096, 0x5a);
    const callbackResults = { express: [], bun: [] };
    const createTransfer = () => async (url, mediaDir, options) => {
      expect(url).toBe('https://www.tiktok.com/@target/video/1234567890');
      expect(options).toEqual({ quality: 'hd' });
      fs.mkdirSync(mediaDir, { recursive: true });
      fs.writeFileSync(path.join(mediaDir, 'fixture.mp4'), mediaBytes);
      return {
        ok: true,
        files: [{ url: '/media-files/fixture.mp4', type: 'video' }],
      };
    };

    const makeOptions = (runtime) => ({
      downloadDir: path.join(root, runtime),
      downloadMediaFn: createTransfer(),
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

    expect({ status: expressResponse.status, body: expressResponse.body }).toEqual({
      status: bunResponse.status,
      body: bunBody,
    });
    expect(callbackResults.bun).toEqual(callbackResults.express);
    for (const runtime of ['express', 'bun']) {
      expect(fs.readFileSync(path.join(root, runtime, 'fixture.mp4'))).toEqual(mediaBytes);
    }
  });
});
