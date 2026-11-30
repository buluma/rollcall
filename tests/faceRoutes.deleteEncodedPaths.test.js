'use strict';

// Delete routes against the real faceIndexer, vaultStore, mediaMeta and
// mediaScanner, so request URLs carry the scanner's percent-encoding while
// Vault records and media metadata stay keyed by the decoded path.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('./helpers/nativeFetchRequest');

const RELS = ['sub/plain.jpg', 'my clip.jpg', 'café.jpg', 'sub dir/nested.jpg'];

let mediaDir;
let dataDir;
let faceIndexer;
let vaultStore;
let mediaMeta;
let scanner;
let createFaceRoutes;

beforeEach(() => {
  jest.resetModules();
  mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc57-media-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc57-data-'));
  process.env.ROLLCALL_MEDIA_DIR = mediaDir;
  process.env.ROLLCALL_DATA_DIR = dataDir;
  faceIndexer = require('../lib/faceIndexer');
  vaultStore = require('../lib/vaultStore');
  mediaMeta = require('../lib/mediaMeta');
  scanner = require('../lib/mediaScanner');
  ({ createFaceRoutes } = require('../lib/faceRoutes'));
});

afterEach(() => {
  fs.rmSync(mediaDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  delete process.env.ROLLCALL_MEDIA_DIR;
  delete process.env.ROLLCALL_DATA_DIR;
});

function addFile(rel, videoId, { vault = true } = {}) {
  const abs = path.join(mediaDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const bytes = `bytes of ${rel}`;
  fs.writeFileSync(abs, bytes);
  mediaMeta.setMediaMeta(rel, {
    sourceUrl: `https://www.tiktok.com/@someone/video/${videoId}`,
  });
  if (!vault) return null;
  return vaultStore.createItem({
    storageName: rel,
    originalName: path.basename(rel),
    type: 'image',
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  });
}

// URLs exactly as the Library receives them from the media scanner.
function scannedUrls() {
  const out = [];
  scanner.scanMediaDir(mediaDir, mediaDir, out);
  return new Map(out.map((file) => [vaultStore.relFromUrl(file.url), file.url]));
}

function mount() {
  const app = express();
  app.use(express.json());
  app.use(
    createFaceRoutes({
      mediaDataDir: mediaDir,
      scanMediaDir: scanner.scanMediaDir,
      mediaExts: scanner.MEDIA_EXTS,
      facesBuildIndex: () => {},
      facesStatus: () => ({ running: false, done: 0, total: 0, phase: 'idle', error: null }),
      getPersons: () => [],
      getFaceCoverage: () => ({ indexed: [], detected: [] }),
      getDuplicatePersonSuggestions: () => ({ suggestions: [], capped: false }),
      renamePerson: () => true,
      mergePerson: () => true,
      deletePerson: () => true,
      getPersonWithFaces: () => null,
      rejectFace: () => true,
      reassignFace: () => true,
      unpinFace: () => true,
      setFaceCover: () => ({ ok: true, cover: true }),
      deleteMediaFile: faceIndexer.deleteMediaFile,
      deleteMediaFiles: faceIndexer.deleteMediaFiles,
      linkPersonJid: () => true,
      getFavorites: () => [],
      toggleFavorite: () => true,
      getMediaForPerson: () => null,
    }),
  );
  return request(app);
}

function expectRecoverable(item, rel) {
  const deleted = vaultStore.list({ deleted: true }).find((entry) => entry.id === item.id);
  expect(deleted).toEqual(expect.objectContaining({ storageName: rel }));
  expect(fs.existsSync(path.join(mediaDir, rel))).toBe(false);
  const restored = vaultStore.restore(mediaDir, item.id);
  expect(restored).toEqual(expect.objectContaining({ id: item.id, deletedAt: null }));
  expect(fs.readFileSync(path.join(mediaDir, rel), 'utf8')).toBe(`bytes of ${rel}`);
}

test('batch delete keeps recovery copies and tombstones for encoded paths', async () => {
  const items = RELS.map((rel, i) => addFile(rel, `7000000000000000${i}`));
  const keep = 'keep me.jpg';
  addFile(keep, '70000000000000009', { vault: false });
  const urls = scannedUrls();
  expect(urls.get('my clip.jpg')).toBe('/media-files/my%20clip.jpg');

  const res = await mount()
    .delete('/batch')
    .send({ urls: [...RELS.map((rel) => urls.get(rel)), '/media-files/../escape.jpg'] });

  expect(res.status).toBe(200);
  expect(res.body.results.map((item) => item.ok)).toEqual([true, true, true, true, false]);
  expect(mediaMeta.getAllMediaMeta()).toEqual({ [keep]: expect.any(Object) });
  expect(mediaMeta.getExcludedVideoIds().sort()).toEqual(
    RELS.map((_, i) => `7000000000000000${i}`),
  );
  RELS.forEach((rel, i) => expectRecoverable(items[i], rel));
  expect(fs.existsSync(path.join(mediaDir, keep))).toBe(true);
});

test('single delete removes metadata and records a tombstone for an encoded path', async () => {
  const rel = 'sub dir/café clip.jpg';
  const item = addFile(rel, '7111111111111111111');
  const url = scannedUrls().get(rel);
  expect(url).toBe('/media-files/sub%20dir/caf%C3%A9%20clip.jpg');

  const res = await mount().delete('/media').send({ url });

  expect(res.status).toBe(200);
  expect(mediaMeta.getMediaMeta(rel)).toBeFalsy();
  expect(mediaMeta.getExcludedVideoIds()).toEqual(['7111111111111111111']);
  expectRecoverable(item, rel);
});
