'use strict';
const crypto = require('node:crypto');
const auth = require('./auth');

function parseCookie(header, name) {
  for (const part of (header || '').split(';')) {
    const equal = part.indexOf('=');
    if (equal < 0 || part.slice(0, equal).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(equal + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function createHttpAuth(env = process.env) {
  const token = env.INDEXER_AUTH_TOKEN || null;
  const secret = env.ROLLCALL_SESSION_SECRET || null;
  const passwordHash = env.ROLLCALL_AUTH_PASSWORD_HASH || null;
  const vaultHash = env.ROLLCALL_VAULT_PASSWORD_HASH || null;
  const configured = Boolean(passwordHash && secret);
  const vaultConfigured = Boolean(vaultHash && secret);
  const vaultSecret = secret
    ? crypto.createHmac('sha256', secret).update('rollcall-vault-session').digest('base64url')
    : null;
  const attempts = new Map();
  const windowMs = 15 * 60 * 1000;
  function serializeCookie(name, value, options = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'SameSite=Strict'];
    if (options.httpOnly) parts.push('HttpOnly');
    if (env.ROLLCALL_COOKIE_SECURE === 'true') parts.push('Secure');
    if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
    return parts.join('; ');
  }
  function authenticate(headers, allowTokenCookie = false) {
    if (token && headers.get('x-indexer-token') === token) return 'token';
    if (
      configured &&
      auth.verifySession(parseCookie(headers.get('cookie'), 'rollcall_session'), secret)
    )
      return 'session';
    // The cookie is only for token-only deployments. Once browser password auth
    // is configured the browser must use its session, so a token left in an old
    // cookie can't bypass it; API clients still send the X-Indexer-Token header.
    if (
      allowTokenCookie &&
      token &&
      !configured &&
      parseCookie(headers.get('cookie'), 'indexer_token') === token
    )
      return 'token';
    return null;
  }
  function vaultAuthenticate(headers) {
    return vaultConfigured &&
      auth.verifySession(parseCookie(headers.get('cookie'), 'rollcall_vault_session'), vaultSecret)
      ? 'session'
      : null;
  }
  function csrfValid(headers, method, authenticatedBy) {
    if (authenticatedBy !== 'session' || ['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;
    const supplied = headers.get('x-rollcall-csrf');
    const expected = parseCookie(headers.get('cookie'), 'rollcall_csrf');
    const a = Buffer.from(supplied || '');
    const b = Buffer.from(expected || '');
    return Boolean(supplied && expected && a.length === b.length && crypto.timingSafeEqual(a, b));
  }
  function login(password, address, vault = false) {
    if (!(vault ? vaultConfigured : configured))
      return {
        status: 404,
        body: {
          error: vault
            ? 'vault lock is not configured'
            : 'browser authentication is not configured',
        },
      };
    const now = Date.now();
    // Separate app and vault buckets, and prune expired entries to keep memory bounded.
    for (const [key, value] of attempts)
      if (now - value.startedAt >= windowMs) attempts.delete(key);
    const key = `${vault ? 'vault' : 'app'}:${address || 'unknown'}`;
    const attempt = attempts.get(key) || { count: 0, startedAt: now };
    attempts.set(key, attempt);
    if (attempt.count >= 5)
      return {
        status: 429,
        body: { error: 'too many login attempts' },
        headers: {
          'Retry-After': String(Math.ceil((windowMs - (now - attempt.startedAt)) / 1000)),
        },
      };
    if (
      typeof password !== 'string' ||
      password.length < 1 ||
      password.length > 1024 ||
      !auth.verifyPassword(password, vault ? vaultHash : passwordHash)
    ) {
      attempt.count++;
      return { status: 401, body: { error: 'invalid credentials' } };
    }
    attempts.delete(key);
    const cookies = [
      serializeCookie(
        vault ? 'rollcall_vault_session' : 'rollcall_session',
        auth.signSession(vault ? vaultSecret : secret),
        { httpOnly: true },
      ),
    ];
    if (!vault)
      cookies.push(serializeCookie('rollcall_csrf', crypto.randomBytes(32).toString('base64url')));
    return { status: 200, body: vault ? { unlocked: true } : { authenticated: true }, cookies };
  }
  function logout(vault = false) {
    const cookies = [
      serializeCookie(vault ? 'rollcall_vault_session' : 'rollcall_session', '', {
        httpOnly: true,
        maxAge: 0,
      }),
    ];
    if (!vault) cookies.push(serializeCookie('rollcall_csrf', '', { maxAge: 0 }));
    return { status: 200, body: vault ? { unlocked: false } : { authenticated: false }, cookies };
  }
  return {
    token,
    configured,
    vaultConfigured,
    vaultSecret,
    authenticate,
    vaultAuthenticate,
    csrfValid,
    serializeCookie,
    login,
    logout,
  };
}
module.exports = { createHttpAuth, parseCookie };
