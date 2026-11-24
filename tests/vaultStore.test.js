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

  it('treats deleting a released file as a Library delete, not a Vault soft-delete', () => {
    fs.writeFileSync(path.join(mediaDir, 'released.jpg'), 'image bytes');
    vaultStore.createItem({ storageName: 'released.jpg', type: 'image' });
    vaultStore.releaseFiles(['released.jpg']);

    expect(vaultStore.prepareDelete(mediaDir, '/media-files/released.jpg')).toBeNull();
    expect(fs.existsSync(path.join(dataDir, '.vault-trash'))).toBe(false);
    expect(vaultStore.list({ deleted: true })).toEqual([]);
  });

  it('treats only a non-empty, fully vaulted file set as Vault-only media', () => {
    const urls = ['/media-files/a.jpg', '/media-files/b%20c.jpg'];
    expect(vaultStore.onlyVaultMedia()(urls)).toBe(false);
    vaultStore.createItem({ storageName: 'a.jpg', type: 'image' });
    expect(vaultStore.onlyVaultMedia()(urls)).toBe(false);
    vaultStore.createItem({ storageName: 'b c.jpg', type: 'image' });
    const onlyVault = vaultStore.onlyVaultMedia();
    expect(onlyVault(urls)).toBe(true);
    expect(onlyVault([])).toBe(false);
    vaultStore.releaseFiles(['a.jpg']);
    expect(vaultStore.onlyVaultMedia()(urls)).toBe(false);
  });
});

describe('Vault membership', () => {
  test('releases a person’s files while preserving independent and shared membership', () => {
    jest.resetModules();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-membership-'));
    const previousDataDir = process.env.ROLLCALL_DATA_DIR;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    try {
      const vault = require('../lib/vaultStore');
      const independent = { storageName: 'independent.jpg', type: 'image' };
      const shared = { storageName: 'shared.jpg', type: 'image' };
      const exclusive = { storageName: 'exclusive.jpg', type: 'image' };
      vault.createItem(independent);
      vault.setPersonMembership('p1', 'First', [independent, shared, exclusive], true, ['@FIRST']);
      vault.setPersonMembership('p2', 'Second', [shared], true);

      const memberships = () =>
        vault
          .decorate([independent, shared, exclusive].map(({ storageName: rel }) => ({ rel })))
          .map((file) => Boolean(file.vaultId));

      expect(memberships()).toEqual([true, true, true]);
      expect(vault.releaseFiles([exclusive.storageName])).toBe(1);
      expect(vault.releaseFiles([exclusive.storageName])).toBe(0);
      expect(memberships()).toEqual([true, true, false]);
      const later = { storageName: 'later.jpg', type: 'image' };
      vault.captureAuthoredMedia(later, 'first');
      vault.captureAuthoredMedia(exclusive, 'first');
      expect(vault.isVaulted(later.storageName)).toBe(true);
      expect(vault.isVaulted(exclusive.storageName)).toBe(false);
      for (const filename of ['indexed.jpg', exclusive.storageName]) {
        fs.writeFileSync(path.join(dataDir, filename), 'media bytes');
      }
      vault.captureIndexedMedia(
        [{ id: 'p1', mediaUrls: ['/media-files/indexed.jpg', '/media-files/exclusive.jpg'] }],
        dataDir,
      );
      expect(vault.isVaulted('indexed.jpg')).toBe(true);
      expect(vault.isVaulted(exclusive.storageName)).toBe(false);
      vault.setPersonMembership('p1', null, [], false);
      expect(memberships()).toEqual([true, true, false]);
      expect(vault.isVaulted(later.storageName)).toBe(false);
      expect(vault.isVaulted('indexed.jpg')).toBe(false);
      vault.setPersonMembership('p2', null, [], false);
      expect(memberships()).toEqual([true, false, false]);
      expect(vault.listPeople()).toEqual([]);
      expect(vault.list({ deleted: true })).toEqual([]);
    } finally {
      if (previousDataDir === undefined) delete process.env.ROLLCALL_DATA_DIR;
      else process.env.ROLLCALL_DATA_DIR = previousDataDir;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
