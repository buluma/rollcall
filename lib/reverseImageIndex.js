'use strict';

const fs = require('fs/promises');
const crypto = require('crypto');
const sharp = require('sharp');
const sidecar = require('./faceSidecarClient');

// Build the same fingerprint for query images and explicitly authorized source
// images. A failed face detector is an error, not a silent empty face result.
async function fingerprintImage(
  filePath,
  { detectFaces = sidecar.detectFaces, includeFaces = true } = {},
) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile() || stat.size > 20 * 1024 * 1024) throw new Error('Image exceeds size limit');
  const bytes = await fs.readFile(filePath);
  if (bytes.length > 20 * 1024 * 1024) throw new Error('Image exceeds size limit');
  const metadata = await sharp(bytes, { limitInputPixels: 40000000 }).metadata();
  if (!['jpeg', 'png', 'webp', 'gif'].includes(metadata.format))
    throw new Error('Unsupported image');
  const pixels = await sharp(bytes, { limitInputPixels: 40000000 })
    .removeAlpha()
    .greyscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer();
  let bits = '';
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++)
      bits += pixels[row * 9 + col] > pixels[row * 9 + col + 1] ? '1' : '0';
  }
  const dhash = BigInt(`0b${bits}`).toString(16).padStart(16, '0');
  const result = {
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    dhash,
    faces: [],
  };
  if (includeFaces) {
    const detected = await detectFaces(filePath);
    if (!detected.ok)
      throw new Error(`Face detection failed: ${detected.error || 'unknown error'}`);
    const after = await fs.stat(filePath);
    if (
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      throw new Error('Image changed during indexing');
    result.faces = detected.faces.map((face) => ({
      embedding: Array.from(face.embedding),
      region: { x: face.x, y: face.y, w: face.w, h: face.h },
    }));
  }
  return result;
}

async function prepareAuthorizedRecord(
  filePath,
  { authorized, sourceUrl, context = {} } = {},
  options,
) {
  if (authorized !== true) throw new Error('Explicit authorization is required');
  let url;
  try {
    url = new URL(sourceUrl);
  } catch {
    throw new Error('A valid HTTP(S) source URL is required');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('A valid HTTP(S) source URL is required');
  const fingerprint = await fingerprintImage(filePath, options);
  return { authorized: true, sourceUrl: url.href, context, ...fingerprint };
}

module.exports = { fingerprintImage, prepareAuthorizedRecord };
