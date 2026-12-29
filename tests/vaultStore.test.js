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

  it('says whether all, some or none of a file set is in the Vault', () => {
    const urls = ['/media-files/a.jpg', '/media-files/b%20c.jpg'];
    expect(vaultStore.vaultShare()(urls)).toBeNull();
    vaultStore.createItem({ storageName: 'b c.jpg', type: 'image' });
    expect(vaultStore.vaultShare()(urls)).toBe('some');
    vaultStore.createItem({ storageName: 'a.jpg', type: 'image' });
    expect(vaultStore.vaultShare()(urls)).toBe('all');
    expect(vaultStore.vaultShare()([])).toBeNull();
    expect(vaultStore.vaultShare()()).toBeNull();
  });
});

describe('moving files to and from the trash', () => {
  let mediaDir;
  let dataDir;
  let vaultStore;
  const name = 'clip.mp4';
  const url = `/media-files/${name}`;
  const media = () => path.join(mediaDir, name);
  const stat = (file) => fs.statSync(file);

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-move-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-move-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    vaultStore = require('../lib/vaultStore');
    fs.writeFileSync(media(), 'video bytes', { mode: 0o644 });
    fs.utimesSync(media(), 1000, 1000);
    vaultStore.createItem({ storageName: name, type: 'video', size: 11 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    require('../lib/sqliteStore').close();
    for (const dir of [mediaDir, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.ROLLCALL_MEDIA_DIR;
    delete process.env.ROLLCALL_DATA_DIR;
  });

  // As if the trash were on another disk, or the disk had no hard links.
  const withoutLinks = (code) =>
    jest.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error(code), { code });
    });

  it('does not copy the file, and keeps its date', () => {
    const copy = jest.spyOn(fs, 'copyFileSync');
    const { ino } = stat(media());
    const prepared = vaultStore.prepareDelete(mediaDir, url);
    // Until the delete is complete, the file is still where it was.
    expect(stat(media()).ino).toBe(ino);
    expect(stat(prepared.trashPath).ino).toBe(ino);
    fs.rmSync(media());
    vaultStore.completeDeletes([prepared]);
    expect(fs.readFileSync(prepared.trashPath, 'utf8')).toBe('video bytes');

    vaultStore.restore(mediaDir, prepared.item.id);
    expect(stat(media())).toMatchObject({ ino, mtimeMs: 1000 * 1000 });
    expect(stat(media()).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(prepared.trashPath)).toBe(false);
    expect(copy).not.toHaveBeenCalled();
  });

  it('leaves the file as it was when the delete does not go through', () => {
    const prepared = vaultStore.prepareDelete(mediaDir, url);
    vaultStore.abortDelete(prepared);
    expect(fs.existsSync(prepared.trashPath)).toBe(false);
    expect(fs.readFileSync(media(), 'utf8')).toBe('video bytes');
    expect(stat(media()).mode & 0o777).toBe(0o644);
    expect(vaultStore.listTrash().total).toBe(0);
  });

  for (const code of ['EXDEV', 'EPERM', 'ENOTSUP']) {
    it(`copies when the file cannot be linked (${code})`, () => {
      withoutLinks(code);
      const prepared = vaultStore.prepareDelete(mediaDir, url);
      expect(stat(prepared.trashPath).ino).not.toBe(stat(media()).ino);
      expect(stat(prepared.trashPath).mode & 0o777).toBe(0o600);
      fs.rmSync(media());
      vaultStore.completeDeletes([prepared]);
      vaultStore.restore(mediaDir, prepared.item.id);
      expect(fs.readFileSync(media(), 'utf8')).toBe('video bytes');
      expect(fs.existsSync(prepared.trashPath)).toBe(false);
    });
  }

  it('copies what a symbolic link points at', () => {
    const elsewhere = path.join(dataDir, 'elsewhere.mp4');
    fs.renameSync(media(), elsewhere);
    fs.symlinkSync(elsewhere, media());
    const { trashPath } = vaultStore.prepareDelete(mediaDir, url);
    expect(fs.lstatSync(trashPath).isFile()).toBe(true);
    expect(stat(trashPath).ino).not.toBe(stat(elsewhere).ino);
  });

  it('replaces what an interrupted delete left in the trash', () => {
    const { trashPath } = vaultStore.prepareDelete(mediaDir, url);
    fs.rmSync(trashPath);
    fs.writeFileSync(trashPath, 'half');
    vaultStore.prepareDelete(mediaDir, url);
    expect(fs.readFileSync(trashPath, 'utf8')).toBe('video bytes');
  });

  it('never restores over another file, linked or copied', () => {
    const prepared = vaultStore.prepareDelete(mediaDir, url);
    fs.rmSync(media());
    vaultStore.completeDeletes([prepared]);
    const taken = () => {
      // Taken after restore() has looked, so only placing the file can notice.
      const exists = fs.existsSync;
      jest.spyOn(fs, 'existsSync').mockImplementation((file) => {
        if (file !== media()) return exists(file);
        fs.writeFileSync(media(), 'someone else');
        return false;
      });
    };
    for (const prepare of [() => {}, () => withoutLinks('EXDEV')]) {
      prepare();
      taken();
      expect(() => vaultStore.restore(mediaDir, prepared.item.id)).toThrow(/EEXIST/);
      jest.restoreAllMocks();
      expect(fs.readFileSync(media(), 'utf8')).toBe('someone else');
      expect(vaultStore.listTrash().items[0].available).toBe(true);
      fs.rmSync(media());
    }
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

describe('Vault restore', () => {
  let mediaDir;
  let dataDir;
  let vaultStore;
  let sqliteStore;

  beforeEach(() => {
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-data-'));
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    vaultStore = require('../lib/vaultStore');
    sqliteStore = require('../lib/sqliteStore');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(mediaDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    delete process.env.ROLLCALL_MEDIA_DIR;
    delete process.env.ROLLCALL_DATA_DIR;
  });

  function deleteVaultFile(storageName) {
    fs.mkdirSync(path.dirname(path.join(mediaDir, storageName)), { recursive: true });
    fs.writeFileSync(path.join(mediaDir, storageName), 'image bytes');
    const item = vaultStore.createItem({
      storageName,
      originalName: 'kept.jpg',
      type: 'image',
      size: 11,
      sha256: 'c'.repeat(64),
    });
    const prepared = vaultStore.prepareDelete(mediaDir, vaultStore.urlFromRel(storageName));
    vaultStore.completeDeletes([prepared]);
    fs.rmSync(path.join(mediaDir, storageName));
    return { item, trashPath: prepared.trashPath };
  }

  it('keeps a failed restore retryable without exposing an unvaulted file', () => {
    const { item, trashPath } = deleteVaultFile('sub dir/nested.jpg');
    const destination = path.join(mediaDir, 'sub dir/nested.jpg');
    const set = sqliteStore.set;
    const failing = jest.spyOn(sqliteStore, 'set').mockImplementation(() => {
      throw new Error('disk full');
    });

    expect(() => vaultStore.restore(mediaDir, item.id)).toThrow('disk full');
    // Neither a Library-visible file nor a lost recovery copy may survive.
    expect(fs.existsSync(destination)).toBe(false);
    expect(fs.existsSync(trashPath)).toBe(true);
    expect(vaultStore.list({ deleted: true })).toEqual([expect.objectContaining({ id: item.id })]);

    failing.mockImplementation(set);
    const restored = vaultStore.restore(mediaDir, item.id);
    expect(restored).toMatchObject({ id: item.id, deletedAt: null, indexStatus: 'queued' });
    expect(fs.readFileSync(destination, 'utf8')).toBe('image bytes');
    expect(fs.existsSync(trashPath)).toBe(false);
    expect(vaultStore.isVaulted('sub dir/nested.jpg')).toBe(true);
  });

  it('rolls the record back when the file copy fails', () => {
    const { item, trashPath } = deleteVaultFile('copy-fails.jpg');
    const destination = path.join(mediaDir, 'copy-fails.jpg');
    // Only files that cannot be linked, as on another disk, are copied.
    const unlinkable = jest.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('other disk'), { code: 'EXDEV' });
    });
    const copy = fs.copyFileSync;
    const failing = jest.spyOn(fs, 'copyFileSync').mockImplementation((_from, to) => {
      fs.writeFileSync(to, 'partial');
      throw new Error('copy interrupted');
    });

    expect(() => vaultStore.restore(mediaDir, item.id)).toThrow('copy interrupted');
    expect(fs.existsSync(destination)).toBe(false);
    expect(fs.existsSync(trashPath)).toBe(true);
    expect(vaultStore.list({ deleted: true })).toEqual([expect.objectContaining({ id: item.id })]);

    failing.mockImplementation(copy);
    expect(vaultStore.restore(mediaDir, item.id)).toMatchObject({ deletedAt: null });
    expect(fs.readFileSync(destination, 'utf8')).toBe('image bytes');
    unlinkable.mockRestore();
    failing.mockRestore();
  });
});
