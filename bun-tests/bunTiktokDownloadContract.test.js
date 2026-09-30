import { afterEach, describe, expect, it, mock } from 'bun:test';
import { createRequire } from 'node:module';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';
import { createBunRouter } from '../lib/bunRouter.js';

const require = createRequire(import.meta.url);
const { AbortSignal, Request, Response } = globalThis;
const clientMock = {
  resolveVideo: mock(async () => ({
    ok: true,
    videoCandidates: [{ url: 'https://8.8.8.8/fixture.mp4' }],
  })),
  resolveShareUrl: mock(async (url) => url),
  extractHandle: mock(() => '@target'),
};
const mediaMetaMock = {
  downloadThumb: mock(async () => null),
  setMediaMeta: mock(),
  recordImport: mock(),
};
mock.module(require.resolve('../lib/tiktokClient'), () => clientMock);
mock.module(require.resolve('../lib/tiktokProfileScraper'), () => ({}));
mock.module(require.resolve('../lib/mediaMeta'), () => mediaMetaMock);
const { createTiktokRoutes } = require('../lib/tiktokRoutes');

let root;
const originalFetch = globalThis.fetch;

async function withExpressServer(app, run) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe('Bun and Express TikTok download contract under bun:test', () => {
  it('matches successful transfer results, downloaded bytes, and indexing callbacks', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-bun-tiktok-contract-'));
    clientMock.resolveVideo.mockClear();
    clientMock.resolveShareUrl.mockClear();
    clientMock.extractHandle.mockClear();
    mediaMetaMock.downloadThumb.mockClear();
    mediaMetaMock.setMediaMeta.mockClear();
    const mediaBytes = Buffer.alloc(4096, 0x5a);
    const callbackResults = { express: [], bun: [] };
    const fetchMock = mock(
      async () =>
        new Response(Readable.toWeb(Readable.from([mediaBytes])), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        }),
    );
    globalThis.fetch = fetchMock;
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
        const response = await originalFetch(`${baseUrl}/tiktok/download`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      }),
      bunRouter
        .dispatch(
          new Request('http://localhost/download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
        )
        .then(async (response) => ({ status: response.status, body: await response.json() })),
    ]);
    const normalize = (value) =>
      JSON.parse(
        JSON.stringify(value).replace(/tiktok-\d+-[a-f0-9]+\.mp4/g, 'tiktok-<generated>.mp4'),
      );

    expect(expressResponse.body).toMatchObject({ ok: true });
    expect(bunResponse.body).toMatchObject({ ok: true });
    expect(normalize(expressResponse)).toEqual(normalize(bunResponse));
    expect(normalize(callbackResults.bun)).toEqual(normalize(callbackResults.express));
    for (const runtime of ['express', 'bun']) {
      const files = fs.readdirSync(path.join(root, runtime));
      expect(files).toHaveLength(1);
      expect(fs.readFileSync(path.join(root, runtime, files[0]))).toEqual(mediaBytes);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://8.8.8.8/fixture.mp4',
      expect.objectContaining({
        method: 'get',
        redirect: 'manual',
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({ Accept: '*/*' }),
      }),
    );
    expect(clientMock.resolveVideo).toHaveBeenCalledTimes(2);
    expect(clientMock.resolveVideo).toHaveBeenCalledWith(body.url, 'hd');
  });
});
