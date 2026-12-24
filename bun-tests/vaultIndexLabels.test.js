/* global Buffer, setTimeout */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-vault-labels-'));
const root = path.join(data, 'media');
fs.mkdirSync(root);

const picture = (background) =>
  sharp({ create: { width: 32, height: 32, channels: 3, background } })
    .jpeg()
    .toBuffer();
let slow;

// Finds no faces, and never answers for the `slow` picture while `dropSlow` is
// set: an unanswered request is what the indexer treats as worth retrying.
let dropSlow = true;
const sidecar = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString();
    if (dropSlow && body.includes(slow.toString('base64'))) return req.socket.destroy();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/health' ? { ok: true } : { faces: [], clusters: [] }));
  });
});

let request;
let app;
let vault;
let indexer;
const token = 'vault-label-test-token';

beforeAll(async () => {
  slow = await picture('#aa0000');
  await new Promise((resolve) => sidecar.listen(0, '127.0.0.1', resolve));
  process.env.ROLLCALL_DATA_DIR = data;
  process.env.ROLLCALL_MEDIA_DIR = root;
  process.env.ROLLCALL_SIDECAR_URL = `http://127.0.0.1:${sidecar.address().port}`;
  process.env.INDEXER_AUTH_TOKEN = token;
  request = require('../tests/helpers/nativeFetchRequest');
  vault = require('../lib/vaultStore');
  indexer = require('../lib/faceIndexer');
  app = require('../server').createApp();
});
afterAll(() => {
  sidecar.closeAllConnections();
  sidecar.close();
  require('../lib/sqliteStore').close();
  fs.rmSync(data, { recursive: true, force: true });
});

const label = (name) => {
  const { indexStatus, indexError } = vault.list().find((item) => item.originalName === name);
  return [indexStatus, indexError];
};

async function until(ready) {
  for (let i = 0; i < 300 && !ready(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(ready()).toBe(true);
}

function addToVault(storageName, status, error) {
  const item = vault.createItem({
    storageName,
    originalName: storageName,
    type: 'image',
    size: 1,
    sha256: storageName,
  });
  vault.setIndexStatus([item.id], status, error);
}

test('a whole-library scan corrects the labels of files it indexed', async () => {
  fs.mkdirSync(path.join(root, 'pinned:1'));
  fs.writeFileSync(path.join(root, 'pinned:1/a b.jpg'), await picture('#00aa00'));
  fs.writeFileSync(path.join(root, 'done.jpg'), await picture('#0000aa'));
  addToVault('pinned:1/a b.jpg', 'queued', null);
  addToVault('done.jpg', 'failed', 'Cluster failed: timeout');
  addToVault('gone.jpg', 'queued', null);

  const scan = await request(app).post('/api/media/index-faces').set('X-Indexer-Token', token);
  expect(scan.body).toMatchObject({ started: true, total: 2 });
  await until(() => label('done.jpg')[0] === 'indexed');
  expect(label('done.jpg')).toEqual(['indexed', null]);
  expect(label('pinned:1/a b.jpg')).toEqual(['indexed', null]);
  // Not in the index, so its label still says so.
  expect(label('gone.jpg')).toEqual(['queued', null]);
});

test('a scan that finds nothing new still corrects a stale label', async () => {
  addToVault('done.jpg', 'failed', 'indexing failed');
  const outcome = await indexer.buildIndex([{ url: '/media-files/done.jpg', type: 'image' }]);
  expect(outcome).toMatchObject({ ok: true, indexed: 0 });
  expect(label('done.jpg')).toEqual(['indexed', null]);
});

test('only the file that could not be read is labelled failed', async () => {
  const upload = await request(app)
    .post('/api/media/upload')
    .set('X-Indexer-Token', token)
    .attach('files', await picture('#777777'), 'good.jpg')
    .attach('files', slow, 'slow.jpg');
  expect(upload.status).toBe(201);
  await until(() => label('slow.jpg')[0] === 'failed');
  expect(label('good.jpg')).toEqual(['indexed', null]);

  dropSlow = false;
  await request(app).post('/api/media/index-faces').set('X-Indexer-Token', token);
  await until(() => label('slow.jpg')[0] === 'indexed');
  expect(label('slow.jpg')).toEqual(['indexed', null]);
});
