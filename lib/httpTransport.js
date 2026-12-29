'use strict';

// Shared JSON/query/response policy; file streaming stays in each runtime.
const JSON_LIMIT = 1024 * 1024;
const parsedRequests = new WeakMap();
const { Readable } = require('node:stream');
const { createGunzip, createInflate, createBrotliDecompress } = require('node:zlib');

function parseJson(buffer, contentType = '') {
  const charset = /;\s*charset\s*=\s*"?([^;"\s]+)/i.exec(contentType)?.[1] || 'utf-8';
  let text;
  try {
    if (!/^utf-/i.test(charset)) throw new Error('unsupported encoding');
    text = new TextDecoder(charset).decode(buffer).replace(/^\uFEFF/, '');
  } catch {
    return { error: { status: 415, body: { error: 'unsupported encoding' } } };
  }
  if (!text.length) return { body: {} };
  try {
    // Match Express's strict JSON contract: arrays and objects are accepted.
    if (!['{', '['].includes(text.trimStart()[0])) throw new Error('invalid JSON');
    return { body: JSON.parse(text) };
  } catch {
    return { error: { status: 400, body: { error: 'invalid JSON' } } };
  }
}

function sendResult(res, result) {
  for (const cookie of result.cookies || []) res.append('Set-Cookie', cookie);
  for (const [name, value] of Object.entries(result.headers || {})) res.set(name, value);
  return res.status(result.status || 200).json(result.body);
}

function expressJson(express) {
  const raw = express.raw({ type: 'application/json', limit: JSON_LIMIT });
  return (req, res, next) =>
    raw(req, res, (error) => {
      if (error)
        return sendResult(res, {
          status: error.status || 400,
          body: {
            error:
              error.status === 413
                ? 'request entity too large'
                : error.status === 415
                  ? 'unsupported encoding'
                  : 'invalid JSON',
          },
        });
      if (Buffer.isBuffer(req.body)) {
        const parsed = parseJson(req.body, req.get('content-type'));
        if (parsed.error) return sendResult(res, parsed.error);
        req.body = parsed.body;
      }
      next();
    });
}

function json(value, status = 200, headers = {}) {
  const responseHeaders = new Headers(headers);
  if (!responseHeaders.has('Content-Type'))
    responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(value), { status, headers: responseHeaders });
}

function routePattern(pattern) {
  if (pattern instanceof RegExp) return { regex: pattern, names: null };
  const names = [];
  const source = pattern
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        names.push(part.slice(1));
        return '([^/]+)';
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${source}/?$`, 'i'), names };
}

function notFound(request) {
  const url = new URL(request.url);
  const target = `${url.pathname}${url.search}`;
  const message = `Cannot ${request.method} ${target}`.replace(/[&<>"']/g, (character) => {
    return {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[character];
  });
  const body =
    '<!DOCTYPE html>\n' +
    '<html lang="en">\n' +
    '<head>\n' +
    '<meta charset="utf-8">\n' +
    '<title>Error</title>\n' +
    '</head>\n' +
    '<body>\n' +
    `<pre>${message}</pre>\n` +
    '</body>\n' +
    '</html>\n';
  return new Response(body, {
    status: 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

async function readJson(request) {
  if (parsedRequests.has(request)) return parsedRequests.get(request);
  const parsed = await readJsonStream(request);
  parsedRequests.set(request, parsed);
  return parsed;
}

async function readJsonStream(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    return { body: undefined };
  }
  let stream = request.body;
  const encoding = request.headers.get('content-encoding')?.toLowerCase() || 'identity';
  const decoders = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress };
  if (stream && encoding !== 'identity') {
    if (!Object.hasOwn(decoders, encoding))
      return { error: json({ error: 'unsupported encoding' }, 415) };
    const source = Readable.fromWeb(stream);
    const decoder = decoders[encoding]();
    source.once('error', (error) => decoder.destroy(error));
    decoder.once('close', () => source.destroy());
    stream = Readable.toWeb(source.pipe(decoder));
  }
  const reader = stream?.getReader();
  if (!reader) return { body: {} };
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > JSON_LIMIT) {
        await reader.cancel().catch(() => {});
        return { error: json({ error: 'request entity too large' }, 413) };
      }
      chunks.push(value);
    }
    if (!size) return { body: {} };
    const parsed = parseJson(Buffer.concat(chunks), request.headers.get('content-type'));
    if (parsed.error) return { error: json(parsed.error.body, parsed.error.status) };
    return parsed;
  } catch {
    return { error: json({ error: 'invalid JSON' }, 400) };
  }
}

function queryObject(searchParams) {
  const query = Object.create(null);
  for (const [key, value] of searchParams) {
    if (query[key] === undefined) query[key] = value;
    else if (Array.isArray(query[key])) query[key].push(value);
    else query[key] = [query[key], value];
  }
  return query;
}

function responseAdapter(resolve) {
  let status = 200;
  let sent = false;
  const headers = new Headers();
  const res = {
    get headersSent() {
      return sent;
    },
    status(code) {
      status = code;
      return res;
    },
    set(name, value) {
      headers.set(name, value);
      return res;
    },
    append(name, value) {
      headers.append(name, value);
      return res;
    },
    json(value) {
      if (!sent) {
        sent = true;
        headers.set('Content-Type', 'application/json; charset=utf-8');
        resolve(new Response(JSON.stringify(value), { status, headers }));
      }
      return res;
    },
    // For bytes; the caller sets their Content-Type.
    send(body) {
      if (!sent) {
        sent = true;
        resolve(new Response(body, { status, headers }));
      }
      return res;
    },
    redirect(code, location) {
      if (!sent) {
        sent = true;
        headers.set('Location', location);
        const reason =
          {
            301: 'Moved Permanently',
            302: 'Found',
            303: 'See Other',
            307: 'Temporary Redirect',
            308: 'Permanent Redirect',
          }[code] || 'Redirect';
        headers.set('Content-Type', 'text/plain; charset=utf-8');
        resolve(new Response(`${reason}. Redirecting to ${location}`, { status: code, headers }));
      }
      return res;
    },
  };
  return res;
}

module.exports = {
  JSON_LIMIT,
  json,
  routePattern,
  notFound,
  readJson,
  queryObject,
  responseAdapter,
  expressJson,
  sendResult,
};
