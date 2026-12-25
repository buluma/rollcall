import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const lib = path.join(import.meta.dir, '..', 'lib');
const url = '/media-files/photo.jpg';
let root;
let data;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'album-sizes-'));
  data = fs.mkdtempSync(path.join(os.tmpdir(), 'album-sizes-data-'));
  await sharp({ create: { width: 400, height: 600, channels: 3, background: '#888' } })
    .jpeg()
    .toFile(path.join(root, 'photo.jpg'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

// Each call is a server process of its own, so nothing is kept in memory.
// With readable: false any attempt to open the image fails.
function sizeInNewProcess({ readable = true } = {}) {
  const script = `
    if (${!readable}) require.cache[require.resolve('sharp')] = {
      exports: () => { throw new Error('image was opened'); },
    };
    const { albumFaceMetadata } = require(${JSON.stringify(path.join(lib, 'albumCovers.js'))});
    const face = { x: 100, y: 120, w: 80, h: 90, score: 0.9 };
    albumFaceMetadata(${JSON.stringify(root)}, [{ url: '${url}', type: 'image', description: '#a' }], { '${url}': [face] })
      .then(({ sizes }) => console.log(JSON.stringify(sizes['${url}'] ?? null)));
  `;
  const file = path.join(data, 'probe.cjs');
  fs.writeFileSync(
    file,
    script.replace("require.resolve('sharp')", JSON.stringify(require.resolve('sharp'))),
  );
  const run = spawnSync(process.execPath, [file], {
    encoding: 'utf8',
    env: { ...process.env, ROLLCALL_DATA_DIR: data },
  });
  expect(run.stderr).toBe('');
  return JSON.parse(run.stdout);
}

test('keeps measured sizes across restarts and measures a changed file again', async () => {
  expect(sizeInNewProcess({ readable: false })).toBe(null);
  expect(sizeInNewProcess()).toEqual({ width: 400, height: 600 });
  expect(sizeInNewProcess({ readable: false })).toEqual({ width: 400, height: 600 });

  await sharp({ create: { width: 500, height: 700, channels: 3, background: '#888' } })
    .jpeg()
    .toFile(path.join(root, 'photo.jpg'));
  expect(sizeInNewProcess({ readable: false })).toBe(null);
  expect(sizeInNewProcess()).toEqual({ width: 500, height: 700 });
});
