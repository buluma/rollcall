'use strict';

const auth = require('./auth');
const vaultStore = require('./vaultStore');
const { resolveMediaPath } = require('./mediaPath');

function isVaultUnlocked(req, { configured, secret }) {
  if (!configured) return true;
  const cookieHeader =
    (typeof req?.get === 'function' && req.get('cookie')) ||
    req?.headers?.get?.('cookie') ||
    req?.headers?.cookie ||
    '';
  const match = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('rollcall_vault_session='));
  if (!match) return false;
  let token;
  try {
    token = decodeURIComponent(match.slice('rollcall_vault_session='.length));
  } catch {
    return false;
  }
  return auth.verifySession(token, secret);
}

function isVaultedMediaUrl(mediaRoot, url) {
  if (!mediaRoot || typeof url !== 'string' || !url.startsWith('/media-files/')) return true;
  const target = resolveMediaPath(mediaRoot, url.slice('/media-files/'.length));
  return !target || Boolean(vaultStore.findMediaItem(mediaRoot, target.rel));
}

function createVaultedMediaUrlLookup(mediaRoot) {
  const findMediaItem = mediaRoot ? vaultStore.createMediaItemLookup(mediaRoot) : null;
  const cache = new Map();
  return (url) => {
    if (cache.has(url)) return cache.get(url);
    if (!mediaRoot || typeof url !== 'string' || !url.startsWith('/media-files/')) {
      cache.set(url, true);
      return true;
    }
    const target = resolveMediaPath(mediaRoot, url.slice('/media-files/'.length));
    const vaulted = !target || Boolean(findMediaItem(target.rel));
    cache.set(url, vaulted);
    return vaulted;
  };
}

module.exports = { isVaultUnlocked, isVaultedMediaUrl, createVaultedMediaUrlLookup };
