import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-durations-'));
const root = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
fs.mkdirSync(root);
const store = require('../lib/sqliteStore');
const mediaMeta = require('../lib/mediaMeta');
const { fillVideoDurations, probeDuration } = require('../lib/videoDurations');
const logger = { info: mock(), warn: mock() };

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const durations = () =>
  Object.fromEntries(
    Object.entries(mediaMeta.getAllMediaMeta()).map(([rel, meta]) => [rel, meta.duration]),
  );
const fill = (probe) => fillVideoDurations({ mediaDir: root, probe, logger });

beforeEach(() => {
  store.set('media-meta', {
    'known.mp4': { duration: 12 },
    'upload.mp4': { author: 'Alice' },
    'sub/none.MOV': { duration: null },
    'photo.jpg': {},
  });
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  for (const rel of ['known.mp4', 'upload.mp4', 'sub/none.MOV', 'photo.jpg'])
    fs.writeFileSync(path.join(root, rel), 'x');
});

test('reads only the videos without a length, once', async () => {
  const probe = mock(async () => 754.196);
  expect(await fill(probe)).toBe(2);
  expect(probe.mock.calls.map(([file]) => path.relative(root, file)).sort()).toEqual([
    'sub/none.MOV',
    'upload.mp4',
  ]);
  expect(durations()).toEqual({
    'known.mp4': 12,
    'upload.mp4': 754.2,
    'sub/none.MOV': 754.2,
    'photo.jpg': undefined,
  });
  expect(mediaMeta.getMediaMeta('upload.mp4').author).toBe('Alice');
  expect(await fill(probe)).toBe(0);
  expect(probe).toHaveBeenCalledTimes(2);
});

test('an unreadable video is remembered and shown without a length', async () => {
  const probe = mock(async () => 0);
  await fill(probe);
  await fill(probe);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(mediaMeta.applyMediaMeta({}, mediaMeta.getMediaMeta('upload.mp4')).duration).toBe(
    undefined,
  );
  expect(mediaMeta.applyMediaMeta({}, mediaMeta.getMediaMeta('known.mp4')).duration).toBe(12);
});

test('a failure that may pass is tried again, and missing files are skipped', async () => {
  fs.rmSync(path.join(root, 'sub/none.MOV'));
  const probe = mock(async () => {
    throw new Error('ffprobe timed out');
  });
  expect(await fill(probe)).toBe(0);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(await fill(async () => 5)).toBe(1);
  expect(durations()['sub/none.MOV']).toBe(null);
});

test('metadata saved or deleted while probing is kept that way', async () => {
  await fill(async (file) => {
    if (file.endsWith('upload.mp4')) mediaMeta.setMediaMeta('upload.mp4', { author: 'Bob' });
    else mediaMeta.deleteMediaMeta('sub/none.MOV');
    return 30;
  });
  expect(mediaMeta.getMediaMeta('upload.mp4')).toEqual({ author: 'Bob', duration: 30 });
  expect(mediaMeta.getMediaMeta('sub/none.MOV')).toBe(null);
});

const withFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 ? test : test.skip;
withFfmpeg('probeDuration reads a real video, and gives 0 for a broken one', async () => {
  const clip = path.join(data, 'clip.mp4');
  spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=2', '-y', clip]);
  expect(await probeDuration(clip)).toBeCloseTo(2, 1);
  expect(await probeDuration(path.join(root, 'upload.mp4'))).toBe(0);
});
