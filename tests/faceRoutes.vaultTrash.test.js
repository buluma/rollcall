'use strict';

// The Vault trash page (RC-169): what it lists, its pictures, and restoring
// or deleting several files at once. Nothing of it may show while locked.
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const DAY = 24 * 60 * 60;

describe('Vault trash', () => {
  let mediaDir;
  let dataDir;
  let env;
  let vaultStore;
  let faceCorrections;
  let agent;
  let locked;
  let image;

  beforeEach(async () => {
    env = { ...process.env };
    jest.resetModules();
    mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-trash-media-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-trash-data-'));
    delete process.env.INDEXER_AUTH_TOKEN;
    delete process.env.ROLLCALL_AUTH_PASSWORD_HASH;
    process.env.ROLLCALL_MEDIA_DIR = mediaDir;
    process.env.ROLLCALL_DATA_DIR = dataDir;
    process.env.ROLLCALL_VAULT_TRASH_DAYS = '10';
    process.env.ROLLCALL_SESSION_SECRET = 'test-session-secret-that-is-long-enough';
    const { hashPassword } = require('../lib/auth');
    process.env.ROLLCALL_VAULT_PASSWORD_HASH = hashPassword('vault secret');
    vaultStore = require('../lib/vaultStore');
    faceCorrections = require('../lib/faceCorrections');
    const request = require('./helpers/nativeFetchRequest');
    const app = require('../server').createApp();
    locked = request(app);
    agent = request.agent(app);
    await agent.post('/api/vault/unlock').send({ password: 'vault secret' });
    image = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#888' } })
      .jpeg()
      .toBuffer();
  });

  afterEach(() => {
    require('../lib/sqliteStore').close();
    process.env = env;
    for (const dir of [mediaDir, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const url = (name) => `/media-files/${name}`;
  const inMedia = (name) => fs.existsSync(path.join(mediaDir, name));
  const trashFiles = () =>
    fs.readdirSync(path.join(dataDir, '.vault-trash'), { recursive: true }).sort();
  // Found by its record, as a picture's hashed name can end like any file's.
  function removeRecoveryCopy({ id }) {
    const { trashName } = require('../lib/sqliteStore').get('vault').items[id];
    fs.rmSync(path.join(dataDir, '.vault-trash', trashName));
  }
  function add(name, type = 'image') {
    fs.writeFileSync(path.join(mediaDir, name), image);
    return vaultStore.createItem({
      storageName: name,
      originalName: `my ${name}`,
      type,
      size: image.length,
      sha256: name,
    });
  }
  const remove = (...names) =>
    agent.delete('/api/media/batch').send({ urls: names.map((name) => url(name)) });
  const trash = async (client = agent) => (await client.get('/api/media/vault/trash')).body;

  it('lists each file with its dates and size, and the total', async () => {
    const item = add('a.jpg');
    const b = add('b.jpg');
    fs.writeFileSync(path.join(mediaDir, 'library.jpg'), image);
    expect((await agent.delete('/api/media/media').send({ url: url('a.jpg') })).body).toEqual({
      success: true,
      trashed: 1,
    });
    // Only Vault files go to the trash.
    expect((await remove('b.jpg', 'library.jpg')).body).toMatchObject({ deleted: 2, trashed: 1 });
    removeRecoveryCopy(b);

    const { items, ...rest } = await trash();
    expect(rest).toEqual({
      total: 2,
      size: image.length,
      keepDays: 10,
      autoDelete: false,
      photos: 0,
    });
    const a = items.find(({ id }) => id === item.id);
    expect(a).toEqual({
      id: item.id,
      name: 'my a.jpg',
      type: 'image',
      size: image.length,
      deletedAt: expect.any(Number),
      expiresAt: a.deletedAt + 10 * DAY,
      available: true,
    });
    expect(items.find(({ name }) => name === 'my b.jpg').available).toBe(false);
    expect((await agent.get('/api/media/vault/trash?summary=true')).body).toEqual(rest);
  });

  it('shows and changes nothing while the Vault is locked', async () => {
    const { id } = add('a.jpg');
    await remove('a.jpg');
    const responses = [
      await locked.get('/api/media/vault/trash'),
      await locked.get('/api/media/vault/trash?summary=true'),
      await locked.get(`/api/media/vault/trash/${id}/thumb`),
      await locked.post('/api/media/vault/trash/restore').send({ ids: [id] }),
      await locked.post('/api/media/vault/trash/delete').send({ ids: [id] }),
    ];
    for (const response of responses) {
      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'Vault locked' });
    }
    expect((await trash()).total).toBe(1);
  });

  it('has a private picture of each file, and none for one that is gone', async () => {
    const { id } = add('a.jpg');
    const other = add('b.jpg');
    await remove('a.jpg');
    const picture = await agent.get(`/api/media/vault/trash/${id}/thumb`);
    expect(picture.status).toBe(200);
    expect(picture.headers['content-type']).toBe('image/jpeg');
    expect(picture.headers['cache-control']).toContain('no-store');
    // An item that is not in the trash has its picture elsewhere.
    for (const missing of [other.id, 'nope']) {
      expect((await agent.get(`/api/media/vault/trash/${missing}/thumb`)).status).toBe(404);
    }
  });

  it('restores several files and says which could not be, and why', async () => {
    // The name of a.jpg's picture, grid-<hash>.jpg, ends in "c.jpg" with this ID (RC-177).
    const randomUUID = jest
      .spyOn(require('crypto'), 'randomUUID')
      .mockReturnValueOnce('e28d5d41-6128-49ad-b05a-bc59ac395e63');
    const items = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'].map(add);
    randomUUID.mockRestore();
    await remove('a.jpg', 'b.jpg', 'c.jpg', 'd.jpg');
    await agent.get(`/api/media/vault/trash/${items[0].id}/thumb`);
    fs.writeFileSync(path.join(mediaDir, 'b.jpg'), 'taken');
    removeRecoveryCopy(items[2]);

    const { status, body } = await agent
      .post('/api/media/vault/trash/restore')
      .send({ ids: [...items.map(({ id }) => id), 'nope'] });
    expect(status).toBe(200);
    expect(body.done).toEqual([items[0].id, items[3].id]);
    expect(body.failed).toEqual([
      { id: items[1].id, error: 'a file with this vault name already exists' },
      { id: items[2].id, error: 'the recovery copy is missing' },
      { id: 'nope', error: 'it is no longer in the trash' },
    ]);
    expect(inMedia('a.jpg') && inMedia('d.jpg')).toBe(true);
    expect((await trash()).items.map(({ name }) => name).sort()).toEqual(['my b.jpg', 'my c.jpg']);
    // The picture of a restored file went with it.
    expect(trashFiles().filter((file) => file.includes('grid-'))).toEqual([]);
  });

  it('deletes only the chosen files for good, with their pictures and corrections', async () => {
    const [a, b, c] = ['a.jpg', 'b.jpg', 'c.jpg'].map(add);
    await remove('a.jpg', 'b.jpg');
    await agent.get(`/api/media/vault/trash/${a.id}/thumb`);
    const box = { frameSec: null, x: 0, y: 0, w: 10, h: 10 };
    faceCorrections.rememberRejected({ id: 'fa', mediaUrl: url('a.jpg'), ...box });
    faceCorrections.rememberRejected({ id: 'fb', mediaUrl: url('b.jpg'), ...box });

    const { body } = await agent
      .post('/api/media/vault/trash/delete')
      .send({ ids: [a.id, c.id, 'nope'] });
    expect(body.done).toEqual([a.id]);
    // One that is still in the Vault is left alone.
    expect(body.failed.map(({ id }) => id)).toEqual([c.id, 'nope']);
    expect(inMedia('c.jpg')).toBe(true);
    expect((await trash()).items.map(({ id }) => id)).toEqual([b.id]);
    expect(trashFiles().filter((file) => /a\.jpg|grid-/.test(file))).toEqual([]);
    // Another file may get the name later, but b can still come back.
    const seen = (name) =>
      faceCorrections.applyCorrections([{ id: 'new', mediaUrl: url(name), ...box }], [], [])
        .rejected.length;
    expect([seen('a.jpg'), seen('b.jpg')]).toEqual([0, 1]);
  });

  it('can delete the record of a file whose recovery copy is missing', async () => {
    const { id } = add('a.jpg');
    await remove('a.jpg');
    fs.rmSync(path.join(dataDir, '.vault-trash', trashFiles()[0]));
    const { body } = await agent.post('/api/media/vault/trash/delete').send({ ids: [id] });
    expect(body).toEqual({ done: [id], failed: [] });
    expect((await trash()).total).toBe(0);
  });

  it('deletes the other files when one cannot be removed, and says which stayed', async () => {
    const [a, b, c] = ['a.jpg', 'b.jpg', 'c.jpg'].map(add);
    await remove('a.jpg', 'b.jpg', 'c.jpg');
    // rmSync refuses a folder.
    const stuck = path.join(dataDir, '.vault-trash', `${b.id}-b.jpg`);
    fs.rmSync(stuck);
    fs.mkdirSync(stuck);
    const { status, body } = await agent
      .post('/api/media/vault/trash/delete')
      .send({ ids: [a.id, b.id, c.id, 'nope'] });
    expect(status).toBe(200);
    expect(body).toEqual({
      done: [a.id, c.id],
      failed: [
        { id: b.id, error: expect.stringMatching(/^it could not be deleted \(\w+\)$/) },
        { id: 'nope', error: 'it is no longer in the trash' },
      ],
    });
    expect((await trash()).items.map(({ id }) => id)).toEqual([b.id]);
  });

  it('reads and writes the Vault as often for many files as for two', async () => {
    const store = require('../lib/sqliteStore');
    const names = Array.from({ length: 10 }, (_, i) => `f${i}.jpg`);
    names.forEach(add);
    const count = async (...files) => {
      const calls = { importJson: 0, set: 0 };
      const originals = { importJson: store.importJson, set: store.set };
      for (const method of Object.keys(calls))
        store[method] = (namespace, ...args) => {
          if (namespace === 'vault') calls[method]++;
          return originals[method](namespace, ...args);
        };
      try {
        expect((await remove(...files)).body.trashed).toBe(files.length);
      } finally {
        Object.assign(store, originals);
      }
      return calls;
    };
    const two = await count(...names.slice(0, 2));
    expect(two.set).toBeGreaterThan(0);
    expect(await count(...names.slice(2))).toEqual(two);
    expect((await trash()).total).toBe(10);
  });

  it('refuses requests without a list of files', async () => {
    for (const action of ['restore', 'delete'])
      for (const ids of [undefined, [], 'a', [1], ['']]) {
        const res = await agent.post(`/api/media/vault/trash/${action}`).send({ ids });
        expect(res.status).toBe(400);
      }
  });

  it('the cleanup script keeps videos whose photos are still to be saved', async () => {
    const items = ['a.jpg', 'b.mp4', 'c.mp4'].map((name) =>
      add(name, name.endsWith('.mp4') ? 'video' : 'image'),
    );
    await remove('a.jpg', 'b.mp4', 'c.mp4');
    const store = require('../lib/sqliteStore');
    const vault = store.get('vault');
    for (const { id } of items) {
      vault.items[id].deletedAt -= 11 * DAY;
      vault.items[id].uploadedAt -= 12 * DAY;
    }
    store.set('vault', vault);
    const [, , { id, deletedAt }] = items.map((item) => vault.items[item.id]);
    vaultStore.setTrashPhotos({ id, deletedAt }, { done: true });

    const run = (photos) =>
      require('child_process')
        .spawnSync(
          process.execPath,
          [path.join(__dirname, '../scripts/prune-vault-trash.js'), '--apply'],
          { env: { ...process.env, ROLLCALL_VAULT_TRASH_PHOTOS: photos } },
        )
        .stdout.toString();
    const output = run('6');
    expect(output).toContain('Removed 2 recovery copy');
    expect(output).toContain('Kept 1 video(s) because their photos are not saved yet.');
    expect((await trash()).items.map((item) => item.id)).toEqual([items[1].id]);
    expect(run('0')).toContain('Removed 1 recovery copy');
  });

  it('the cleanup script keeps files as long as the page says', async () => {
    const [a, b] = ['a.jpg', 'b.jpg'].map(add);
    await remove('a.jpg', 'b.jpg');
    const store = require('../lib/sqliteStore');
    const vault = store.get('vault');
    vault.items[a.id].deletedAt -= 11 * DAY;
    vault.items[b.id].deletedAt -= 9 * DAY;
    // The script keeps files that were deleted before they were uploaded.
    for (const { id } of [a, b]) vault.items[id].uploadedAt -= 12 * DAY;
    store.set('vault', vault);
    const run = (...args) =>
      require('child_process').spawnSync(process.execPath, [
        path.join(__dirname, '../scripts/prune-vault-trash.js'),
        ...args,
      ]);
    expect(run().stdout.toString()).toContain('Dry run: 1 deleted item(s) older than 10 day(s).');
    expect(run('--older-than-days', 'x').status).toBe(2);
    expect(run('--older-than-days').status).toBe(2);
    expect(run('--older-than-days', '5').stdout.toString()).toContain('Dry run: 2 deleted item(s)');
    expect((await trash()).total).toBe(2);
    expect(run('--apply').stdout.toString()).toContain('Removed 1 recovery copy');
    expect((await trash()).items.map(({ id }) => id)).toEqual([b.id]);

    const stuck = path.join(dataDir, '.vault-trash', `${b.id}-b.jpg`);
    fs.rmSync(stuck);
    fs.mkdirSync(stuck);
    const failed = run('--older-than-days', '5', '--apply');
    expect(failed.status).toBe(1);
    expect(failed.stderr.toString()).toMatch(/^Could not delete 1 item\(s\) \(\w+\)/);
    expect((await trash()).total).toBe(1);
  });
});
