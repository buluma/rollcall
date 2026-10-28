'use strict';

const fs = require('fs');
const net = require('net');
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const { pipeline } = require('stream');
const { promisify } = require('util');

const streamPipeline = promisify(pipeline);

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36',
  Accept: '*/*',
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function classifyDownloadError(err) {
  const message = String(err?.message || err || '');
  const code = err?.code || err?.cause?.code || '';
  if (
    code === 'EPROTO' ||
    code.startsWith('ERR_TLS') ||
    /SSL|TLS|alert internal error|wrong version number/i.test(message)
  ) {
    return 'tls';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
  if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ECONNABORTED') return 'network';
  if (err?.response?.status || err?.status) return `http_${err.response?.status || err.status}`;
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return 'network';
  return 'unknown';
}

function normalizeCandidate(candidate) {
  if (!candidate) return null;
  if (typeof candidate === 'string') return { url: candidate };
  if (candidate.url) return candidate;
  return null;
}

function uniqueCandidates(candidates) {
  const seen = new Set();
  return candidates
    .map(normalizeCandidate)
    .filter(Boolean)
    .filter((candidate) => {
      if (seen.has(candidate.url)) return false;
      seen.add(candidate.url);
      return true;
    });
}

/**
 * Whether `ip` is loopback/private/link-local/reserved — i.e. not something
 * this server should ever fetch on the strength of a third-party API's say-so
 * (candidate URLs come from TikWM/Tiklydown/Musicaldown responses, not
 * directly from the request body, but still untrusted).
 */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true; // multicast/reserved/broadcast
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true; // fe80::/10 link-local
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7 unique-local
    const mappedV4 = ipv4MappedAddress(lower);
    if (mappedV4) return isPrivateIp(mappedV4);
    return false;
  }
  return true; // not a recognisable literal IP — caller resolves it first
}

function ipv4MappedAddress(ip) {
  const address = ip.split('%')[0].toLowerCase();
  if (!net.isIPv6(address)) return null;
  const halves = address.split('::');
  const parseHalf = (half) => {
    const groups = half ? half.split(':') : [];
    const last = groups.at(-1);
    if (!last?.includes('.')) return groups;
    if (!net.isIPv4(last)) return null;
    const octets = last.split('.').map(Number);
    return [
      ...groups.slice(0, -1),
      ((octets[0] << 8) | octets[1]).toString(16),
      ((octets[2] << 8) | octets[3]).toString(16),
    ];
  };
  const left = parseHalf(halves[0]);
  const right = parseHalf(halves[1]);
  if (!left || !right) return null;
  const parts = [...left, ...right];
  const compression = halves.length === 2 ? 8 - parts.length : 0;
  if (compression < 0 || (halves.length === 1 && parts.length !== 8)) return null;
  const groups = halves.length === 2 ? [...left, ...Array(compression).fill('0'), ...right] : parts;
  if (
    groups.length !== 8 ||
    groups.slice(0, 5).some((group) => Number.parseInt(group || '0', 16) !== 0)
  )
    return null;
  if (Number.parseInt(groups[5], 16) !== 0xffff) return null;
  const high = Number.parseInt(groups[6], 16);
  const low = Number.parseInt(groups[7], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/**
 * Rejects a URL that isn't http(s), or resolves (any of its addresses) to a
 * private/loopback/link-local range. Called on the initial candidate URL and
 * on every redirect hop below — HTTP clients don't validate redirect target
 * hosts on their own, so without this a malicious or compromised upstream API
 * could redirect this server into fetching its own internal services (or
 * cloud metadata endpoints) and writing the response to disk.
 *
 * Known residual gap: this does its own DNS lookup rather than pinning the
 * resolved address for the actual connection, so a real-time DNS-rebinding
 * attacker (controlling both the redirect target's DNS and its TTL) could
 * theoretically slip past — out of scope for the third-party TikTok mirrors
 * this module talks to.
 */
async function resolvePublicUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`invalid_url:${urlString}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported_protocol:${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) throw new Error('url_credentials_not_allowed');
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('blocked_private_address:localhost');
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error(`blocked_private_address:${hostname}`);
    return { parsed, hostname, address: hostname, family: net.isIP(hostname) };
  }

  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch (err) {
    throw new Error(`dns_lookup_failed:${err.message}`);
  }
  const blocked = addresses.find((entry) => isPrivateIp(entry.address));
  if (blocked) throw new Error(`blocked_private_address:${blocked.address}`);
  const pinned = addresses[0];
  if (!pinned) throw new Error(`dns_lookup_failed:no_addresses:${hostname}`);
  return { parsed, hostname, address: pinned.address, family: pinned.family };
}

async function assertPublicUrl(urlString) {
  await resolvePublicUrl(urlString);
}

function pinnedLookup(address, family) {
  return (_hostname, options, callback) => {
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

async function requestValidatedUrl(urlString, requestOptions = {}) {
  const { parsed, hostname, address, family } = await resolvePublicUrl(urlString);
  const transport = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    let timer;
    const failTimeout = () => {
      const error = new Error('request timed out');
      error.name = 'TimeoutError';
      error.code = 'ETIMEDOUT';
      request.destroy(error);
    };
    const request = transport.request(
      parsed,
      {
        method: requestOptions.method || 'GET',
        headers: requestOptions.headers,
        lookup: pinnedLookup(address, family),
        ...(parsed.protocol === 'https:' && !net.isIP(hostname) ? { servername: hostname } : {}),
      },
      (response) => {
        response.once('close', () => clearTimeout(timer));
        resolve(response);
      },
    );
    request.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    timer = setTimeout(failTimeout, requestOptions.timeout || 60_000);
    timer.unref?.();
    request.end();
  });
}

/**
 * GETs `url` following redirects manually (validating each hop via
 * assertPublicUrl) rather than relying on fetch's automatic redirect policy.
 */
async function requestFollowingRedirects(url, requestOptions, hopsLeft) {
  const response = await requestValidatedUrl(url, {
    method: requestOptions.method,
    headers: requestOptions.headers,
    timeout: requestOptions.timeout,
  });

  const location = response.headers.location;
  if (REDIRECT_STATUSES.has(response.statusCode) && location) {
    response.destroy();
    if (hopsLeft <= 0) throw new Error('too_many_redirects');
    const nextUrl = new URL(location, url).toString();
    return requestFollowingRedirects(nextUrl, requestOptions, hopsLeft - 1);
  }

  if (response.statusCode < 200 || response.statusCode >= 400) {
    response.destroy();
    const err = new Error(`HTTP ${response.statusCode}`);
    err.response = { status: response.statusCode };
    throw err;
  }

  return { response, finalUrl: url };
}

async function downloadToFile(candidates, outputPath, options = {}) {
  const attempts = [];
  const list = uniqueCandidates(candidates);
  if (!list.length) throw new Error('No download URLs available');

  for (const candidate of list) {
    const label = candidate.label || candidate.url;
    try {
      const { response, finalUrl } = await requestFollowingRedirects(
        candidate.url,
        {
          method: candidate.method || 'get',
          timeout: candidate.timeout || options.timeout || 60000,
          headers: {
            ...DEFAULT_HEADERS,
            ...(options.headers || {}),
            ...(candidate.headers || {}),
          },
        },
        candidate.maxRedirects ?? options.maxRedirects ?? 5,
      );

      await streamPipeline(response, fs.createWriteStream(outputPath));

      const stat = fs.statSync(outputPath);
      const minBytes = candidate.minBytes || options.minBytes || 1024;
      if (stat.size < minBytes) {
        throw new Error(`Downloaded file is too small (${stat.size} bytes)`);
      }

      return {
        ok: true,
        path: outputPath,
        size: stat.size,
        label,
        url: candidate.url,
        finalUrl: finalUrl || candidate.url,
        contentType: response.headers['content-type'] || null,
        attempts,
      };
    } catch (err) {
      try {
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
      } catch {
        // best-effort cleanup
      }
      attempts.push({
        label,
        url: candidate.url,
        code: err?.code || null,
        type: classifyDownloadError(err),
        message: String(err?.message || err),
      });
    }
  }

  const last = attempts[attempts.length - 1];
  const error = new Error(last?.message || 'All download candidates failed');
  error.attempts = attempts;
  error.failureTypes = [...new Set(attempts.map((item) => item.type))];
  throw error;
}

module.exports = {
  classifyDownloadError,
  isPrivateIp,
  assertPublicUrl,
  requestValidatedUrl,
  downloadToFile,
};
