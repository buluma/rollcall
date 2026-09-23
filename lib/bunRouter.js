'use strict';

// The standalone Bun server uses the existing route callbacks while embedded
// consumers continue to receive Express routers. This adapter only implements
// the route/response surface those callbacks use.
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const JSON_LIMIT = 1024 * 1024;

function json(value, status = 200, headers = {}) {
  return Response.json(value, { status, headers });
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

function resolveFile(root, rawPath) {
  let relative;
  try {
    relative = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (relative.includes('\0') || relative.includes('\\')) return null;
  const base = path.resolve(root);
  const candidate = path.resolve(base, relative.replace(/^\/+/, ''));
  if (candidate !== base && !candidate.startsWith(base + path.sep)) return null;
  try {
    const realBase = fs.realpathSync(base);
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realBase && !realCandidate.startsWith(realBase + path.sep)) return null;
    if (!fs.statSync(realCandidate).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function staticDirectory(root) {
  return { bunStaticRoot: root };
}

async function staticResponse(root, rawPath) {
  const file = resolveFile(root, rawPath);
  if (!file) return null;
  const headers = new Headers({ 'Cache-Control': 'public, max-age=0' });
  return new Response(Bun.file(file), { headers });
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
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return { body: undefined };
  }
  const reader = request.body?.getReader();
  if (!reader) return { body: {} };
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > JSON_LIMIT) {
        await reader.cancel();
        return { error: json({ error: 'request entity too large' }, 413) };
      }
      chunks.push(value);
    }
    if (!size) return { body: {} };
    return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { error: json({ error: 'invalid JSON' }, 400) };
  }
}

function queryObject(searchParams) {
  const query = {};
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

function createBunRouter() {
  const routes = [];
  const statics = [];
  const router = {
    use(prefix, middleware) {
      if (!middleware?.bunStaticRoot) throw new TypeError('Unsupported Bun router middleware');
      statics.push({ prefix, root: middleware.bunStaticRoot });
      return router;
    },
    async dispatch(request, server, prefix = '') {
      const url = new URL(request.url);
      const pathname = url.pathname.slice(prefix.length) || '/';
      const method = request.method === 'HEAD' ? 'GET' : request.method;
      for (const entry of statics) {
        if (pathname.toLowerCase().startsWith(entry.prefix.toLowerCase() + '/')) {
          const response = await staticResponse(entry.root, pathname.slice(entry.prefix.length));
          if (response) return response;
        }
      }
      for (const entry of routes) {
        if (entry.method !== method) continue;
        const match = entry.regex.exec(pathname);
        if (!match) continue;
        const parsed = await readJson(request);
        if (parsed.error) return parsed.error;
        const params = {};
        for (let index = 1; index < match.length; index++) {
          try {
            params[entry.names?.[index - 1] ?? index - 1] = entry.names
              ? decodeURIComponent(match[index])
              : match[index];
          } catch {
            return json({ error: 'invalid path' }, 400);
          }
        }
        const nodeRequest =
          request.body && request.headers.get('content-type')?.startsWith('multipart/form-data')
            ? Readable.fromWeb(request.body)
            : Readable.from([]);
        nodeRequest.headers = Object.fromEntries(request.headers);
        nodeRequest.method = request.method;
        nodeRequest.url = pathname + url.search;
        nodeRequest.body = parsed.body;
        nodeRequest.params = params;
        nodeRequest.query = queryObject(url.searchParams);
        nodeRequest.ip = server?.requestIP(request)?.address || 'unknown';
        nodeRequest.get = (name) => request.headers.get(name);
        return new Promise((resolve) => {
          const res = responseAdapter(resolve);
          try {
            Promise.resolve(entry.handler(nodeRequest, res)).catch((error) => {
              if (!res.headersSent) res.status(500).json({ error: error.message });
            });
          } catch (error) {
            if (!res.headersSent) res.status(500).json({ error: error.message });
          }
        });
      }
      return notFound(request);
    },
  };
  for (const method of ['get', 'post', 'patch', 'delete']) {
    router[method] = (pattern, handler) => {
      routes.push({ method: method.toUpperCase(), ...routePattern(pattern), handler });
      return router;
    };
  }
  return router;
}

module.exports = { createBunRouter, staticDirectory, staticResponse, notFound, json, readJson };
