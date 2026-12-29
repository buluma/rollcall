/* global Buffer */
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import express from 'express';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-scan-retry-'));
const root = path.join(data, 'media');
fs.mkdirSync(root);

const MINUTE = 60_000;
const unreachable = { ok: false, error: 'Sidecar unreachable', retryable: true };
const indexed = { ok: true, indexed: 1, skipped: [], retryable: false };

let request;
let createFaceRoutes;
let vault;
let buildIndex;
let app;
let colour = 0;

beforeAll(() => {
  process.env.ROLLCALL_DATA_DIR = data;
  process.env.ROLLCALL_MEDIA_DIR = root;
  mock.module(require.resolve('../lib/logger'), () => ({
    custom: mock(),
    error: mock(),
    warn: mock(),
    info: mock(),
  }));
  request = require('../tests/helpers/nativeFetchRequest');
  ({ createFaceRoutes } = require('../lib/faceRoutes'));
  vault = require('../lib/vaultStore');
});

beforeEach(() => {
  buildIndex = mock();
  const unused = () => true;
  app = express();
  app.use(
    '/api/media',
    createFaceRoutes({
      mediaDataDir: root,
      scanMediaDir: unused,
      mediaExts: new Map([['.jpg', 'image']]),
      facesBuildIndex: buildIndex,
      facesStatus: () => ({ running: false }),
      getPersons: () => [],
      getFaceCoverage: () => ({ indexed: [], detected: [] }),
      getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
      renamePerson: unused,
      mergePerson: unused,
      deletePerson: unused,
      getPersonWithFaces: () => null,
      rejectFace: unused,
      reassignFace: unused,
      unpinFace: unused,
      setFaceCover: unused,
      deleteMediaFile: unused,
      linkPersonJid: unused,
    }),
  );
});

afterEach(() => {
  jest.useRealTimers();
});

afterAll(() => {
  require('../lib/sqliteStore').close();
  fs.rmSync(data, { recursive: true, force: true });
});

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function advance(milliseconds) {
  jest.advanceTimersByTime(milliseconds);
  await flush();
}

// Each picture differs, as an identical one would be a duplicate upload.
async function upload(...names) {
  let pending = request(app).post('/api/media/upload');
  for (const name of names) {
    const background = { r: ++colour, g: 0, b: 0 };
    const picture = await sharp({ create: { width: 8, height: 8, channels: 3, background } })
      .png()
      .toBuffer();
    pending = pending.attach('files', Buffer.from(picture), name);
  }
  const response = await pending;
  expect(response.status).toBe(201);
  await flush();
  return response.body.uploaded;
}

// A run that takes this long by the clock.
const runOf = (milliseconds) => async () => {
  jest.setSystemTime(Date.now() + milliseconds);
  return indexed;
};

const urls = (call) => buildIndex.mock.calls[call][0].map((file) => file.url);
const label = (id) => {
  const { indexStatus, indexError } = vault.list().find((item) => item.id === id);
  return [indexStatus, indexError];
};

test('an upload that could not be indexed is retried until it is', async () => {
  jest.useFakeTimers();
  buildIndex
    .mockResolvedValueOnce(unreachable)
    .mockResolvedValueOnce(unreachable)
    .mockResolvedValue(indexed);

  const [file] = await upload('one.jpg');
  expect(buildIndex).toHaveBeenCalledTimes(1);
  expect(label(file.id)).toEqual(['failed', 'Sidecar unreachable']);

  await advance(MINUTE - 1);
  expect(buildIndex).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(buildIndex).toHaveBeenCalledTimes(2);

  // Still down, so the next wait is twice as long.
  await advance(2 * MINUTE - 1);
  expect(buildIndex).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(buildIndex).toHaveBeenCalledTimes(3);
  expect(buildIndex.mock.calls[2][0]).toEqual(buildIndex.mock.calls[0][0]);
  expect(label(file.id)).toEqual(['indexed', null]);

  await advance(120 * MINUTE);
  expect(buildIndex).toHaveBeenCalledTimes(3);
});

test('only the files that failed transiently are retried', async () => {
  jest.useFakeTimers();
  buildIndex
    .mockImplementationOnce(async (batch) => ({
      ok: true,
      indexed: 2,
      retryable: true,
      skipped: [
        { url: batch[1].url, reason: 'timeout', transient: true },
        { url: batch[2].url, reason: 'image_decode_failed', transient: false },
      ],
    }))
    .mockResolvedValue(indexed);

  const files = await upload('good.jpg', 'slow.jpg', 'corrupt.jpg');
  await advance(MINUTE);
  expect(buildIndex).toHaveBeenCalledTimes(2);
  expect(urls(1)).toEqual([files[1].url]);
});

test('a failure that is not worth retrying is left alone', async () => {
  jest.useFakeTimers();
  buildIndex.mockResolvedValue({ ok: false, error: 'unsupported', retryable: false });

  const [file] = await upload('never.jpg');
  await advance(120 * MINUTE);
  expect(buildIndex).toHaveBeenCalledTimes(1);
  expect(label(file.id)).toEqual(['failed', 'unsupported']);
});

test('a file deleted while it waits is not retried', async () => {
  jest.useFakeTimers();
  buildIndex.mockResolvedValueOnce(unreachable).mockResolvedValue(indexed);

  const files = await upload('deleted.jpg', 'kept.jpg');
  fs.rmSync(path.join(root, decodeURIComponent(files[0].url.split('/').pop())));
  await advance(MINUTE);
  expect(buildIndex).toHaveBeenCalledTimes(2);
  expect(urls(1)).toEqual([files[1].url]);
});

test('files from several failed uploads share one retry', async () => {
  jest.useFakeTimers();
  buildIndex
    .mockResolvedValueOnce(unreachable)
    .mockResolvedValueOnce(unreachable)
    .mockResolvedValue(indexed);

  const [first] = await upload('first.jpg');
  const [second] = await upload('second.jpg');
  await advance(MINUTE);
  expect(buildIndex).toHaveBeenCalledTimes(3);
  expect(urls(2)).toEqual([first.url, second.url]);
});

test('the wait starts short again after a run succeeds', async () => {
  jest.useFakeTimers();
  buildIndex
    .mockResolvedValueOnce(unreachable)
    .mockResolvedValueOnce(indexed)
    .mockResolvedValueOnce(unreachable)
    .mockResolvedValue(indexed);

  await upload('before.jpg');
  await advance(MINUTE);
  expect(buildIndex).toHaveBeenCalledTimes(2);
  await upload('after.jpg');
  expect(buildIndex).toHaveBeenCalledTimes(3);
  await advance(MINUTE);
  expect(buildIndex).toHaveBeenCalledTimes(4);
});

test('files that arrive soon after a run wait and share the next one', async () => {
  jest.useFakeTimers();
  buildIndex.mockImplementation(runOf(10_000));

  await upload('first.jpg');
  expect(buildIndex).toHaveBeenCalledTimes(1);
  const [second] = await upload('second.jpg');
  await advance(30_000);
  const [third] = await upload('third.jpg');
  expect(label(third.id)).toEqual(['queued', null]);

  // Four times as long as the run took, counted from its end.
  await advance(10_000 - 1);
  expect(buildIndex).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(buildIndex).toHaveBeenCalledTimes(2);
  expect(urls(1)).toEqual([second.url, third.url]);
  expect(label(third.id)).toEqual(['indexed', null]);

  await advance(MINUTE);
  await upload('later.jpg');
  expect(buildIndex).toHaveBeenCalledTimes(3);
});

test('files never wait longer than three minutes for the next run', async () => {
  jest.useFakeTimers();
  buildIndex.mockImplementation(runOf(20 * MINUTE));

  await upload('long-run.jpg');
  await upload('waiting.jpg');
  await advance(3 * MINUTE - 1);
  expect(buildIndex).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(buildIndex).toHaveBeenCalledTimes(2);
});

test('a scan someone asks for starts at once, with the files that wait', async () => {
  jest.useFakeTimers();
  buildIndex.mockImplementation(runOf(10_000));

  await upload('before-scan.jpg');
  const [waiting] = await upload('waits.jpg');
  const response = await request(app).post('/api/media/index-faces');
  expect(response.body.started).toBe(true);
  await flush();
  expect(buildIndex).toHaveBeenCalledTimes(2);
  expect(urls(1)).toEqual([waiting.url]);

  // One asked for during a run follows it without a gap.
  let finish;
  await advance(MINUTE);
  buildIndex.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  await upload('running.jpg');
  expect(buildIndex).toHaveBeenCalledTimes(3);
  await request(app).post('/api/media/index-faces');
  const [during] = await upload('during.jpg');
  finish(await runOf(10_000)());
  await flush();
  expect(buildIndex).toHaveBeenCalledTimes(4);
  expect(urls(3)).toEqual([during.url]);
});
