'use strict';

// The standalone Bun server uses the existing route callbacks while embedded
// consumers continue to receive Express routers. This adapter only implements
// the route/response surface those callbacks use.
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const {
  json,
  routePattern,
  notFound,
  readJson,
  queryObject,
  responseAdapter,
} = require('./httpTransport');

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

function staticDirectory(root, authorize) {
  return { bunStaticRoot: root, authorize };
}

async function staticResponse(root, rawPath) {
  const file = resolveFile(root, rawPath);
  if (!file) return null;
  return staticFileResponse(file);
}

function staticFileResponse(file) {
  const headers = new Headers({ 'Cache-Control': 'public, max-age=0' });
  return new Response(Bun.file(file), { headers });
}

function createBunRouter() {
  const routes = [];
  const statics = [];
  const router = {
    use(prefix, middleware) {
      if (!middleware?.bunStaticRoot) throw new TypeError('Unsupported Bun router middleware');
      statics.push({ prefix, root: middleware.bunStaticRoot, authorize: middleware.authorize });
      return router;
    },
    async dispatch(request, server, prefix = '', fallthrough = false) {
      const url = new URL(request.url);
      const pathname = url.pathname.slice(prefix.length) || '/';
      const method = request.method === 'HEAD' ? 'GET' : request.method;
      for (const entry of statics) {
        if (
          method === 'GET' &&
          pathname.toLowerCase().startsWith(entry.prefix.toLowerCase() + '/')
        ) {
          const relativePath = pathname.slice(entry.prefix.length);
          const requestContext = {
            path: relativePath,
            query: queryObject(url.searchParams),
            headers: request.headers,
            get: (name) => request.headers.get(name),
          };
          const denied = entry.authorize?.(requestContext, relativePath);
          if (denied) return json(denied.body, denied.status);
          const response = await staticResponse(entry.root, relativePath);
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
            // Express decodes both named and regex captures before handlers.
            params[entry.names?.[index - 1] ?? index - 1] = decodeURIComponent(match[index]);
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
      return fallthrough ? null : notFound(request);
    },
  };
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    router[method] = (pattern, handler) => {
      routes.push({ method: method.toUpperCase(), ...routePattern(pattern), handler });
      return router;
    };
  }
  return router;
}

module.exports = {
  createBunRouter,
  staticDirectory,
  staticResponse,
  staticFileResponse,
  notFound,
  json,
  readJson,
};
