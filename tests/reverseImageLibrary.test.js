'use strict';

const { describe, test, expect } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { createReverseImageLibrary } = require('../lib/reverseImageLibrary');
const { fingerprintImage } = require('../lib/reverseImageIndex');
const { search } = require('../lib/reverseImageSearch');

describe('reverse image library', () => {
  test('searches library images while enforcing Vault visibility and refreshing changed files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reverse-library-'));
    try {
      const image = path.join(root, 'a.png');
      const hidden = path.join(root, 'vault.png');
      await sharp({ create: { width: 12, height: 12, channels: 3, background: 'red' } })
        .png()
        .toFile(image);
      fs.copyFileSync(image, hidden);
      const files = [
        { url: '/media-files/a.png', type: 'image' },
        { url: '/media-files/vault.png', type: 'image' },
      ];
      const embedding = Array(512).fill(1);
      const vault = {
        decorate: (items) =>
          items.map((item) => (item.url.includes('vault') ? { ...item, vaultId: 'secret' } : item)),
        findByRel: (rel) => (rel === 'vault.png' ? { id: 'secret' } : null),
      };
      const library = createReverseImageLibrary({
        mediaDataDir: root,
        scanMediaDir: (_dir, _base, out) => out.push(...files),
        vault,
        isVaultUnlocked: (req) => req.unlocked,
        storage: {
          readFaceIndex: () => ({
            faces: [{ mediaUrl: '/media-files/a.png', embedding, x: 1, y: 2, w: 3, h: 4 }],
          }),
        },
      });
      const query = await fingerprintImage(image, { includeFaces: false });
      const locked = await library.list({ unlocked: false }, false);
      expect(locked.records[0].mediaType).toBe('image');
      expect(search(query, locked.records).map((item) => item.sourceUrl)).toEqual([
        '/media-files/a.png',
      ]);
      const unlocked = await library.list({ unlocked: true }, false);
      expect(search(query, unlocked.records)).toHaveLength(2);
      expect(library.filterVisible({ unlocked: false }, unlocked.records)).toHaveLength(1);
      const withFaces = await library.list({ unlocked: false }, true);
      expect(search({ faces: [{ embedding }] }, withFaces.records)[0].evidence[0].region).toEqual({
        x: 1,
        y: 2,
        w: 3,
        h: 4,
      });
      await sharp({ create: { width: 12, height: 12, channels: 3, background: 'blue' } })
        .png()
        .toFile(image);
      const refreshed = await library.list({ unlocked: false }, false);
      expect(refreshed.records[0].sha256).not.toBe(query.sha256);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
