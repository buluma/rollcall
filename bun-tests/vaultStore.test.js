import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

describe('vaultStore retention', () => {
  let mediaDir;
  let dataDir;
  let origEnv;
  let vaultStore;

  function clearConfigModules() {
    for (const modulePath of ['../lib/vaultStore', '../lib/sqliteStore', '../lib/config']) {
      delete require.cache[require.resolve(modulePath)];
    }
  }

  beforeEach(() => {
    origEnv = { ...process.env };
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    clearConfigModules();
    vaultStore = require('../lib/vaultStore');
  });

  afterEach(() => {
    process.env = origEnv;
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    clearConfigModules();
  });

  test('dry-runs without changing recovery data, then prunes eligible items on apply', () => {
    const filename = 'upload-123.jpg';
    fs.writeFileSync(path.join(mediaDir, filename), 'image bytes');
    const item = vaultStore.createItem({
      storageName: filename,
      originalName: 'holiday.jpg',
      type: 'image',
      size: 11,
      sha256: 'a'.repeat(64),
    });
    const prepared = vaultStore.prepareDelete(mediaDir, `/media-files/${filename}`);
    vaultStore.completeDeletes([prepared]);
    fs.rmSync(path.join(mediaDir, filename));

    const dryRun = vaultStore.pruneDeleted({ cutoffSeconds: Math.floor(Date.now() / 1000) });
    expect(dryRun.candidates).toHaveLength(1);
    expect(dryRun.removed).toHaveLength(0);
    expect(vaultStore.list({ deleted: true })).toHaveLength(1);
    expect(fs.readdirSync(path.join(dataDir, '.vault-trash'))).toHaveLength(1);

    const applied = vaultStore.pruneDeleted({
      cutoffSeconds: Math.floor(Date.now() / 1000),
      apply: true,
    });
    expect(applied.removed).toEqual([expect.objectContaining({ id: item.id })]);
    expect(vaultStore.list({ deleted: true })).toHaveLength(0);
    expect(fs.readdirSync(path.join(dataDir, '.vault-trash'))).toHaveLength(0);
  });

  test('retains metadata when the recovery copy is already missing', () => {
    fs.writeFileSync(path.join(mediaDir, 'upload-456.jpg'), 'image bytes');
    vaultStore.createItem({
      storageName: 'upload-456.jpg',
      originalName: 'missing.jpg',
      type: 'image',
      size: 11,
      sha256: 'b'.repeat(64),
    });
    const prepared = vaultStore.prepareDelete(mediaDir, '/media-files/upload-456.jpg');
    vaultStore.completeDeletes([prepared]);
    fs.rmSync(prepared.trashPath);

    const result = vaultStore.pruneDeleted({
      cutoffSeconds: Math.floor(Date.now() / 1000),
      apply: true,
    });
    expect(result.removed).toHaveLength(0);
    expect(result.candidates[0].available).toBe(false);
    expect(vaultStore.list({ deleted: true })).toHaveLength(1);
  });
});

// Vault checks match files by this path, so every spelling of a url must
// either decode to the real path or be refused (RC-167 skips decoding for
// plain names).
describe('vaultStore.relFromUrl', () => {
  const { relFromUrl, urlFromRel } = require('../lib/vaultStore');

  test.each([
    ['a.jpg', 'a.jpg'],
    ['sub/deep/tiktok-179-1_x~2.mp4', 'sub/deep/tiktok-179-1_x~2.mp4'],
    ['two%20words.jpg', 'two words.jpg'],
    ['s%75b/%61.jpg', 'sub/a.jpg'],
    ['caf%C3%A9.jpg', 'café.jpg'],
    ['plain café (1).jpg', 'plain café (1).jpg'],
    ['a..b/c.jpg', 'a..b/c.jpg'],
  ])('%s is %s', (encoded, rel) => {
    expect(relFromUrl(`/media-files/${encoded}`)).toBe(rel);
    expect(relFromUrl(urlFromRel(rel))).toBe(rel);
  });

  test.each([
    '',
    '/a.jpg',
    'sub//a.jpg',
    'sub/',
    '.hidden.jpg',
    'sub/.hidden.jpg',
    './a.jpg',
    'sub/../a.jpg',
    '%2e%2e/a.jpg',
    'sub%2Fa.jpg',
    'sub\\a.jpg',
    'sub%5Ca.jpg',
    'a%00.jpg',
    'a\0.jpg',
    'bad%.jpg',
  ])('%j is refused', (encoded) => {
    expect(relFromUrl(`/media-files/${encoded}`)).toBeNull();
  });

  test('anything outside the media files is refused', () => {
    for (const url of ['a.jpg', '/api/media/thumb/a.jpg', '/media-files', null, undefined, 5])
      expect(relFromUrl(url)).toBeNull();
  });
});
