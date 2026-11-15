'use strict';

const { describe, test, expect } = require('bun:test');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { fingerprintImage, prepareAuthorizedRecord } = require('../lib/reverseImageIndex');
const { search } = require('../lib/reverseImageSearch');

describe('reverse image indexing', () => {
  test('prepares an authorized source and matches it against an image query', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reverse-index-'));
    try {
      const file = path.join(dir, 'image.png');
      await sharp({ create: { width: 20, height: 20, channels: 4, background: '#ff000080' } })
        .png()
        .toFile(file);
      const embedding = new Float32Array(512).fill(1);
      const detectFaces = async () => ({
        ok: true,
        faces: [{ embedding, x: 1, y: 2, w: 3, h: 4 }],
      });
      const query = await fingerprintImage(file, { detectFaces });
      const record = await prepareAuthorizedRecord(
        file,
        {
          authorized: true,
          sourceUrl: 'https://example.com/post',
          context: { caption: 'Example' },
        },
        { detectFaces },
      );
      const matches = search(query, [record]);
      expect(matches[0].evidence.map((item) => item.kind)).toContain('exact');
      expect(matches[0].evidence.map((item) => item.kind)).toContain('face');
      expect(matches[0].context.caption).toBe('Example');
      await expect(
        prepareAuthorizedRecord(file, { sourceUrl: 'https://example.com' }),
      ).rejects.toThrow('authorization');
      await expect(
        prepareAuthorizedRecord(file, { authorized: true, sourceUrl: 'javascript:alert(1)' }),
      ).rejects.toThrow('URL');
      await expect(
        fingerprintImage(file, { detectFaces: async () => ({ ok: false, error: 'offline' }) }),
      ).rejects.toThrow('offline');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
