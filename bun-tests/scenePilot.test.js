/* global Buffer, Bun, Response */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import sharp from 'sharp';

const videoTest =
  spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
    ? test
    : test.skip;
const FFMPEG_TEST_TIMEOUT_MS = 30_000;
const SCRIPT = path.resolve(import.meta.dir, '../scripts/scene-pilot.js');

let dir;
let media;
let sidecar;
let embedFails = false;

// A vector that depends only on the picture's main color channel.
async function embed(image) {
  const pixel = await sharp(Buffer.from(image, 'base64')).resize(1, 1).raw().toBuffer();
  const embedding = new Array(512).fill(0);
  embedding[pixel.indexOf(Math.max(...pixel))] = 1;
  return { embedding };
}

function writeClip(name, colors, seconds) {
  const inputs = colors.flatMap((color) => [
    ...['-f', 'lavfi', '-i', `color=${color}:s=64x64:r=5:d=${seconds}`],
  ]);
  const filter = `${colors.map((_, i) => `[${i}]`).join('')}concat=n=${colors.length}[v]`;
  execFileSync('ffmpeg', [
    ...['-loglevel', 'error', '-y', ...inputs, '-filter_complex', filter, '-map', '[v]'],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', path.join(media, name)],
  ]);
}

async function run(...args) {
  const child = Bun.spawn([process.execPath, SCRIPT, ...args], {
    env: { ...process.env, ROLLCALL_SIDECAR_URL: sidecar.url.href },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-pilot-test-'));
  media = path.join(dir, 'media');
  fs.mkdirSync(media);
  sidecar = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === 'GET') return Response.json({ ok: true });
      if (embedFails) return Response.json({ code: 'tagger_not_ready' }, { status: 503 });
      const { images_b64: images } = await req.json();
      return Response.json({ results: await Promise.all(images.map(embed)) });
    },
  });
});

afterAll(() => {
  sidecar?.stop(true);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('scene-pilot', () => {
  test('explains how to call it', async () => {
    const { err, code } = await run();
    expect(code).toBe(2);
    expect(err).toContain('Usage:');
  });

  videoTest(
    'reports totals for long videos only, without names, and changes no file',
    async () => {
      writeClip('secret-scenes.mp4', ['red', 'blue'], 35);
      writeClip('secret-static.mp4', ['red'], 65);
      writeClip('secret-short.mp4', ['red', 'blue'], 5);
      const before = fs.readdirSync(media);

      const { out, err, code } = await run(media);

      expect({ err, code }).toEqual({ err: '', code: 0 });
      expect(out).toContain('1 to 10 min: 2 videos');
      expect(out).toContain('1 of 2 long videos (50%) have a scene their thumbnail does not show');
      expect(out).toContain('GO');
      expect(out).not.toContain('secret');
      expect(fs.readdirSync(media)).toEqual(before);

      embedFails = true;
      const failing = await run(media);
      embedFails = false;
      expect(failing.code).toBe(1);
      expect(failing.err).toContain('tagger_not_ready');
      expect(failing.out).not.toContain('GO');
    },
    FFMPEG_TEST_TIMEOUT_MS,
  );
});
