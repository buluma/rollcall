import { describe, expect, it } from 'bun:test';
import auth from '../lib/auth.js';

const { SESSION_TTL_SECONDS, hashPassword, verifyPassword, signSession, verifySession } = auth;

describe('auth primitives under bun:test', () => {
  it('hashes and verifies passwords without storing the plaintext', () => {
    const encoded = hashPassword('correct horse battery staple');
    expect(encoded).toMatch(/^scrypt\$131072\$8\$1\$[^$]+\$[^$]+$/);
    expect(verifyPassword('correct horse battery staple', encoded)).toBe(true);
    expect(verifyPassword('wrong password', encoded)).toBe(false);
  }, 15_000);

  it('signs sessions and rejects expired or tampered tokens', () => {
    const now = 1_800_000_000;
    const token = signSession('test secret', now);
    expect(verifySession(token, 'test secret', now)).toBe(true);
    expect(verifySession(token, 'test secret', now + SESSION_TTL_SECONDS)).toBe(false);
    expect(verifySession(`${token}x`, 'test secret', now)).toBe(false);
    expect(verifySession(token, 'wrong secret', now)).toBe(false);
  });
});
