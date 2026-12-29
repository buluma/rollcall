#!/usr/bin/env bun
'use strict';

// Pilot for RC-163: how often does a long video hold a scene that its thumbnail
// does not show? Extra search pictures are only worth storing if many do.
//   ROLLCALL_SIDECAR_URL=http://host:8011 bun scripts/scene-pilot.js <media folder> [--videos 100]
// It reads a random sample of videos, Vault ones included, and asks the sidecar
// for their vectors. It stores nothing and prints totals only, never a name.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs } = require('util');

function usage(message) {
  console.error(
    `Error: ${message}\n\nUsage: bun scripts/scene-pilot.js <media folder> [--videos <positive integer>]`,
  );
  process.exit(2);
}

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { videos: { type: 'string' } } });
} catch (err) {
  usage(err.message);
}
if (args.positionals.length !== 1) usage('expected one media folder');
const mediaDir = path.resolve(args.positionals[0]);
const wanted = Number(args.values.videos ?? 100);
if (!Number.isInteger(wanted) || wanted < 1) usage('--videos must be a positive integer');

// Loading the shared modules opens the library's SQLite store. A trial run has
// no business touching the real one.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-pilot-data-'));
process.env.ROLLCALL_DATA_DIR = dataDir;
process.on('exit', () => fs.rmSync(dataDir, { recursive: true, force: true }));

const { scanMediaDir } = require('../lib/mediaScanner');
const { probeDuration } = require('../lib/videoDurations');
const sidecar = require('../lib/faceSidecarClient');
const {
  THUMBNAIL_POSITION,
  sceneLimit,
  dropRepeats,
  readSceneFrame,
  pickSceneFrames,
} = require('../lib/sceneFrames');

// The share of long videos that makes the feature worth building.
const MIN_SHARE = 0.5;
const MAX_SIDECAR_FAILURES = 5;
// The sidecar also serves face detection and search.
const PAUSE_MS = 250;
const GROUPS = [
  { name: '1 to 10 min', maxSeconds: 600 },
  { name: 'over 10 min', maxSeconds: Infinity },
];

class SidecarError extends Error {}

async function embedAll(images) {
  const vectors = [];
  for (let i = 0; i < images.length; i += sidecar.CLIP_MAX_BATCH_SIZE) {
    const batch = await sidecar.embedImages(images.slice(i, i + sidecar.CLIP_MAX_BATCH_SIZE));
    const failed = batch.ok ? batch.results.find((result) => !result.ok) : batch;
    if (failed) throw new SidecarError(failed.error);
    vectors.push(...batch.results.map(({ embedding }) => embedding));
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
  return vectors;
}

async function measure(videoPath, duration, signal) {
  const started = performance.now();
  const thumbnail = await readSceneFrame(videoPath, duration * THUMBNAIL_POSITION, { signal });
  const frames = await pickSceneFrames(videoPath, { duration, signal });
  const readMs = performance.now() - started;
  const [thumbnailVector, ...vectors] = await embedAll([
    thumbnail,
    ...frames.map(({ image }) => image),
  ]);
  const scenes = dropRepeats(
    frames.map(({ t }, i) => ({ t, vector: vectors[i] })),
    thumbnailVector,
  );
  return { readMs, picked: frames.length, scenes: scenes.length };
}

function shuffle(items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

function report(results, failed) {
  for (const { name, maxSeconds } of GROUPS) {
    const minSeconds = maxSeconds === Infinity ? 600 : 0;
    const group = results.filter(({ duration }) => duration > minSeconds && duration <= maxSeconds);
    if (!group.length) {
      console.log(`${name}: no videos`);
      continue;
    }
    const withScene = group.filter(({ scenes }) => scenes).length;
    const atLimit = group.filter(({ scenes, duration }) => scenes === sceneLimit(duration)).length;
    console.log(
      `${name}: ${group.length} videos, ${withScene} with another scene, ${atLimit} at the limit; per video ` +
        `${average(group.map(({ picked }) => picked)).toFixed(1)} pictures checked, ` +
        `${average(group.map(({ scenes }) => scenes)).toFixed(1)} would be stored, ` +
        `${(average(group.map(({ readMs }) => readMs)) / 1000).toFixed(1)} s to read`,
    );
  }
  if (failed) console.log(`${failed} videos could not be read`);
  const withScene = results.filter(({ scenes }) => scenes).length;
  const share = withScene / results.length;
  console.log(
    `${withScene} of ${results.length} long videos (${Math.round(share * 100)}%) have a scene their thumbnail does not show`,
  );
  console.log(
    share >= MIN_SHARE
      ? `GO: at least ${MIN_SHARE * 100}% do`
      : `STOP: fewer than ${MIN_SHARE * 100}% do`,
  );
}

async function main() {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  const { signal } = controller;

  const health = await sidecar.health();
  if (!health.ok) throw new Error(`The sidecar is not available: ${health.error || 'not healthy'}`);
  const files = [];
  scanMediaDir(mediaDir, mediaDir, files);
  const videos = shuffle(files.filter(({ type }) => type === 'video'));

  const results = [];
  let failed = 0;
  let sidecarFailures = 0;
  let lastSidecarError = null;
  for (const { url } of videos) {
    if (results.length >= wanted) break;
    signal.throwIfAborted();
    const videoPath = path.join(mediaDir, decodeURIComponent(url.slice('/media-files/'.length)));
    let duration;
    try {
      duration = await probeDuration(videoPath);
    } catch (err) {
      // The original message holds the file name.
      if (err.code === 'ENOENT') throw new Error('ffprobe is missing', { cause: err });
      failed++;
      continue;
    }
    if (!sceneLimit(duration)) continue;
    try {
      results.push({ duration, ...(await measure(videoPath, duration, signal)) });
      sidecarFailures = 0;
    } catch (err) {
      if (signal.aborted) throw err;
      failed++;
      if (!(err instanceof SidecarError)) continue;
      lastSidecarError = err.message;
      if (++sidecarFailures >= MAX_SIDECAR_FAILURES)
        throw new Error(`The sidecar keeps failing: ${err.message}`, { cause: err });
    }
  }
  if (!results.length)
    throw new Error(
      `No long video could be measured${lastSidecarError ? `: ${lastSidecarError}` : ''}`,
    );
  report(results, failed);
}

main().catch((err) => {
  console.error(err.name === 'AbortError' ? 'Stopped' : err.message);
  process.exitCode = 1;
});
