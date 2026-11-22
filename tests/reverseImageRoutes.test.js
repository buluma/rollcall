'use strict';

const { describe, test, expect } = require('bun:test');
const express = require('express');
const sharp = require('sharp');
const { registerReverseImageRoutes } = require('../lib/reverseImageRoutes');

describe('reverse image routes', () => {
  test('requires authorization, indexes and searches an image, then revokes it', async () => {
    const records = new Map();
    const store = {
      put: (record) => records.set(record.sourceUrl, record),
      remove: (url) => records.delete(url),
      list: () => [...records.values()],
    };
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerReverseImageRoutes(router, { store });
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const bytes = await sharp({
        create: { width: 12, height: 12, channels: 3, background: 'red' },
      })
        .png()
        .toBuffer();
      const sendImage = async (endpoint, fields = {}) => {
        const form = new FormData();
        form.append('image', new Blob([bytes]), 'test.png');
        for (const [key, value] of Object.entries(fields)) form.append(key, value);
        const response = await fetch(base + endpoint, { method: 'POST', body: form });
        return { status: response.status, body: await response.json() };
      };
      const fields = { sourceUrl: 'https://example.com/post', caption: 'A post' };
      expect((await sendImage('/reverse-search/sources', fields)).status).toBe(400);
      expect(
        (await sendImage('/reverse-search/sources', { ...fields, authorized: 'true' })).status,
      ).toBe(200);
      const match = await sendImage('/reverse-search');
      expect(match.body.indexedCount).toBe(1);
      expect(match.body.matches[0].sourceUrl).toBe(fields.sourceUrl);
      expect(match.body.matches[0].context.caption).toBe(fields.caption);
      const revoke = await fetch(base + '/reverse-search/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceUrl: fields.sourceUrl }),
      });
      expect(revoke.status).toBe(200);
      const empty = (await sendImage('/reverse-search')).body;
      expect(empty.matches).toEqual([]);
      expect(empty.indexedCount).toBe(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('embeds the query with CLIP when wired, and falls back to hashes when it fails', async () => {
    const vector = new Float32Array(512).fill(0.044);
    const library = {
      list: async () => ({
        records: [
          {
            authorized: true,
            sourceUrl: '/media-files/clip.mp4',
            mediaUrl: '/media-files/clip.mp4',
            mediaType: 'video',
            faces: [],
            clip: vector,
          },
        ],
        skipped: 0,
      }),
      filterVisible: (_req, records) => records,
    };
    let embedResult = { ok: true, embedding: vector };
    const seenPaths = [];
    const clipEmbedQuery = async (filePath) => {
      seenPaths.push(filePath);
      return embedResult;
    };
    const app = express();
    const router = express.Router();
    registerReverseImageRoutes(router, { store: { list: () => [] }, library, clipEmbedQuery });
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const bytes = await sharp({
        create: { width: 12, height: 12, channels: 3, background: 'blue' },
      })
        .png()
        .toBuffer();
      const query = async () => {
        const form = new FormData();
        form.append('image', new Blob([bytes]), 'q.png');
        const response = await fetch(base + '/reverse-search', { method: 'POST', body: form });
        return { status: response.status, body: await response.json() };
      };

      const hit = await query();
      expect(hit.status).toBe(200);
      expect(hit.body.clipUsed).toBe(true);
      expect(hit.body.matches[0]).toMatchObject({
        mediaUrl: '/media-files/clip.mp4',
        mediaType: 'video',
      });
      expect(hit.body.matches[0].evidence[0]).toMatchObject({ kind: 'visual', method: 'clip' });
      expect(seenPaths).toHaveLength(1);

      embedResult = { ok: false, error: 'tagger_not_ready' };
      const fallback = await query();
      expect(fallback.status).toBe(200);
      expect(fallback.body.clipUsed).toBe(false);
      expect(fallback.body.matches).toEqual([]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // RC-47: authorized sources get a CLIP vector too, so crops of them match.
  test('stores a CLIP vector on authorized sources and matches them through it', async () => {
    const records = new Map();
    const store = {
      put: (record) => records.set(record.sourceUrl, JSON.parse(JSON.stringify(record))),
      remove: (url) => records.delete(url),
      list: () => [...records.values()],
    };
    const vector = new Float32Array(512).fill(0.044);
    let embedResult = { ok: true, embedding: vector };
    const clipEmbedQuery = async () => embedResult;
    const app = express();
    const router = express.Router();
    registerReverseImageRoutes(router, { store, clipEmbedQuery });
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    // A solid image has an all-zero dHash; a split one doesn't, so it can't
    // match a solid source by hash.
    const post = async (endpoint, color, fields = {}, split = false) => {
      const image = sharp({
        create: { width: 12, height: 12, channels: 3, background: color },
      });
      const bytes = await (
        split
          ? image.composite([
              {
                input: { create: { width: 6, height: 12, channels: 3, background: 'white' } },
                left: 0,
                top: 0,
              },
            ])
          : image
      )
        .png()
        .toBuffer();
      const form = new FormData();
      form.append('image', new Blob([bytes]), 'x.png');
      for (const [key, value] of Object.entries(fields)) form.append(key, value);
      const response = await fetch(base + endpoint, { method: 'POST', body: form });
      return { status: response.status, body: await response.json() };
    };
    try {
      const added = await post('/reverse-search/sources', 'red', {
        sourceUrl: 'https://example.com/post',
        authorized: 'true',
      });
      expect(added.status).toBe(200);
      const stored = records.get('https://example.com/post');
      expect(Array.isArray(stored.clip)).toBe(true);
      expect(stored.clip).toHaveLength(512);

      // A different picture (so no hash match) whose CLIP vector agrees.
      const hit = await post('/reverse-search', 'blue', {}, true);
      expect(hit.body.matches[0].sourceUrl).toBe('https://example.com/post');
      expect(hit.body.matches[0].evidence).toEqual([
        { kind: 'visual', method: 'clip', score: expect.closeTo(512 * 0.044 * 0.044, 4) },
      ]);

      // CLIP down while adding: the source is still indexed, just without a vector.
      embedResult = { ok: false, error: 'tagger_not_ready' };
      const noClip = await post('/reverse-search/sources', 'green', {
        sourceUrl: 'https://example.com/other',
        authorized: 'true',
      });
      expect(noClip.status).toBe(200);
      expect(records.get('https://example.com/other').clip).toBeUndefined();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
