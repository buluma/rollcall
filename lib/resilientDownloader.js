'use strict';

const fs = require('fs');
const net = require('net');
const dns = require('dns').promises;
const { pipeline } = require('stream');
const { promisify } = require('util');
const { Readable } = require('stream');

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
    if (lower.startsWith('::ffff:')) {
      const v4 = lower.slice('::ffff:'.length);
      if (net.isIPv4(v4)) return isPrivateIp(v4);
    }
    return false;
  }
  return true; // not a recognisable literal IP — caller resolves it first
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
async function assertPublicUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`invalid_url:${urlString}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported_protocol:${parsed.protocol}`);
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (hostname.toLowerCase() === 'localhost') {
    throw new Error('blocked_private_address:localhost');
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error(`blocked_private_address:${hostname}`);
    return;
  }

  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch (err) {
    throw new Error(`dns_lookup_failed:${err.message}`);
  }
  const blocked = addresses.find((entry) => isPrivateIp(entry.address));
  if (blocked) throw new Error(`blocked_private_address:${blocked.address}`);
}

/**
 * GETs `url` following redirects manually (validating each hop via
 * assertPublicUrl) rather than relying on fetch's automatic redirect policy.
 */
async function requestFollowingRedirects(url, requestOptions, hopsLeft) {
  await assertPublicUrl(url);

  const response = await fetch(url, {
    method: requestOptions.method,
    headers: requestOptions.headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(requestOptions.timeout),
  });

  const location = response.headers.get('location');
  if (REDIRECT_STATUSES.has(response.status) && location) {
    await response.body?.cancel().catch(() => {});
    if (hopsLeft <= 0) throw new Error('too_many_redirects');
    const nextUrl = new URL(location, url).toString();
    return requestFollowingRedirects(nextUrl, requestOptions, hopsLeft - 1);
  }

  if (response.status < 200 || response.status >= 400) {
    await response.body?.cancel().catch(() => {});
    const err = new Error(`HTTP ${response.status}`);
    err.response = { status: response.status };
    if (response.status === 429) err.retryAfter = response.headers.get('retry-after');
    throw err;
  }

  return { response, finalUrl: response.url || url };
}

// Pace the stream itself so backpressure reaches the network reader.
async function* paced(source, rate) {
  const start = Date.now();
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    const delay = start + (bytes * 1000) / rate - Date.now();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    yield chunk;
  }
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
          timeout:
            candidate.timeout || options.timeout || (options.bytesPerSecond ? 3600000 : 60000),
          headers: {
            ...DEFAULT_HEADERS,
            ...(options.headers || {}),
            ...(candidate.headers || {}),
          },
        },
        candidate.maxRedirects ?? options.maxRedirects ?? 5,
      );

      const bodyStream = response.body ? Readable.fromWeb(response.body) : Readable.from([]);
      await streamPipeline(
        options.bytesPerSecond ? paced(bodyStream, options.bytesPerSecond) : bodyStream,
        fs.createWriteStream(outputPath),
      );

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
        contentType: response.headers.get('content-type') || null,
        attempts,
      };
    } catch (err) {
      try {
        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
      } catch {
        // best-effort cleanup
      }
      if (err.response?.status === 429) throw err;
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
  downloadToFile,
};
