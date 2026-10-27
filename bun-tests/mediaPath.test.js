import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mediaPath from '../lib/mediaPath.js';

const { resolveMediaPath } = mediaPath;

describe('media path resolution', () => {
  let root;
  let media;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-media-path-'));
    media = path.join(root, 'media');
    fs.mkdirSync(media);
    fs.mkdirSync(path.join(media, 'nested'));
    fs.writeFileSync(path.join(media, 'nested', 'café %.jpg'), 'image');
    fs.writeFileSync(path.join(root, 'outside.jpg'), 'outside');
    fs.symlinkSync('nested/café %.jpg', path.join(media, 'alias.jpg'));
    fs.symlinkSync(path.join(root, 'outside.jpg'), path.join(media, 'outside.jpg'));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('resolves encoded and already-decoded names to the same actual file', () => {
    const expected = {
      rel: 'nested/café %.jpg',
      absolute: fs.realpathSync(path.join(media, 'nested', 'café %.jpg')),
      exists: true,
      url: '/media-files/nested/caf%C3%A9%20%25.jpg',
    };
    expect(resolveMediaPath(media, 'nested%2Fcaf%C3%A9%20%25.jpg')).toEqual(expected);
    expect(resolveMediaPath(media, 'nested/café %.jpg', { decoded: true })).toEqual(expected);
    expect(resolveMediaPath(media, '/alias.jpg')).toEqual(expected);
    const absolute = fs.realpathSync(path.join(media, 'nested', 'café %.jpg'));
    const fromFilesystemRoot = absolute.slice(1).split('/').map(encodeURIComponent).join('/');
    expect(resolveMediaPath('/', fromFilesystemRoot).absolute).toBe(absolute);
    expect(resolveMediaPath(media, 'missing.jpg')).toMatchObject({
      rel: 'missing.jpg',
      exists: false,
      url: '/media-files/missing.jpg',
    });
  });

  it('rejects invalid, traversal, directory, and outside-root targets', () => {
    for (const input of [
      null,
      '',
      '%',
      'nested%2F..%2Foutside.jpg',
      'nested//x',
      '.hidden',
      'a%5Cb',
      'a%00b',
      'outside.jpg',
      'nested',
    ]) {
      expect(resolveMediaPath(media, input)).toBeNull();
    }
  });
});
