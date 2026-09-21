'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

describe('vaultStore retention', () => {
  let mediaDir;
  let dataDir;
  let vaultStore;

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    vaultStore = require('../lib/vaultStore');
  });

  afterEach(() => {
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    delete process.env.ROLLCALL_MEDIA_DIR;
    delete process.env.ROLLCALL_DATA_DIR;
  });

  it('dry-runs without changing recovery data, then prunes eligible items on apply', () => {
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
    vaultStore.completeDelete(prepared);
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

  it('retains metadata when the recovery copy is already missing', () => {
    fs.writeFileSync(path.join(mediaDir, 'upload-456.jpg'), 'image bytes');
    vaultStore.createItem({
      storageName: 'upload-456.jpg',
      originalName: 'missing.jpg',
      type: 'image',
      size: 11,
      sha256: 'b'.repeat(64),
    });
    const prepared = vaultStore.prepareDelete(mediaDir, '/media-files/upload-456.jpg');
    vaultStore.completeDelete(prepared);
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
