'use strict';

const crypto = require('crypto');

const SESSION_TTL_SECONDS = 8 * 60 * 60;
const SCRYPT_COST = 131072;
const SCRYPT_BLOCK_SIZE = 8;
const SCRYPT_PARALLELISM = 1;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32, {
    N: SCRYPT_COST,
    r: SCRYPT_BLOCK_SIZE,
    p: SCRYPT_PARALLELISM,
    maxmem: 256 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_COST}$${SCRYPT_BLOCK_SIZE}$${SCRYPT_PARALLELISM}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || typeof encoded !== 'string') return false;
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltText, hashText] = parts;
  const cost = Number(n);
  const blockSize = Number(r);
  const parallelism = Number(p);
  if (
    !Number.isInteger(cost) ||
    !Number.isInteger(blockSize) ||
    !Number.isInteger(parallelism) ||
    cost < 16384 ||
    cost > SCRYPT_COST ||
    blockSize < 1 ||
    blockSize > 32 ||
    parallelism < 1 ||
    parallelism > 8
  )
    return false;
  try {
    const expected = Buffer.from(hashText, 'base64url');
    const actual = crypto.scryptSync(
      password,
      Buffer.from(saltText, 'base64url'),
      expected.length,
      {
        N: cost,
        r: blockSize,
        p: parallelism,
        maxmem: 256 * 1024 * 1024,
      },
    );
    return expected.length > 0 && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function signSession(secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  const payload = `${nowSeconds + SESSION_TTL_SECONDS}.${crypto.randomBytes(24).toString('base64url')}`;
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifySession(token, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof token !== 'string' || typeof secret !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expiryText, nonce, signature] = parts;
  const expiry = Number(expiryText);
  if (!Number.isSafeInteger(expiry) || expiry <= nowSeconds || !nonce || !signature) return false;
  const payload = `${expiryText}.${nonce}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  return (
    actualBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

module.exports = {
  SESSION_TTL_SECONDS,
  hashPassword,
  verifyPassword,
  signSession,
  verifySession,
};
