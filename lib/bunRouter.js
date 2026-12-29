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

function staticDirectory(root, isLocked) {
  return { bunStaticRoot: root, isLocked };
}

async function staticResponse(root, rawPath) {
  const file = resolveFile(root, rawPath);
  if (!file) return null;
  const headers = new Headers({ 'Cache-Control': 'public, max-age=0' });
  return new Response(Bun.file(file), { headers });
}

function createBunRouter() {
  const routes = [];
  const statics = [];
  const router = {
    use(prefix, middleware) {
      if (!middleware?.bunStaticRoot) throw new TypeError('Unsupported Bun router middleware');
      statics.push({ prefix, root: middleware.bunStaticRoot, isLocked: middleware.isLocked });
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
          const rawPath = pathname.slice(entry.prefix.length);
          if (entry.isLocked?.(request.headers, rawPath))
            return json({ error: 'Vault locked' }, 403);
          const response = await staticResponse(entry.root, rawPath);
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
          const fail = (error) => {
            if (!res.headersSent) res.status(500).json({ error: error.message });
          };
          // As in Express, a handler either answers or calls next().
          const run = (index) => {
            const handler = entry.handlers[index];
            if (!handler) return resolve(notFound(request));
            const next = (error) => (error ? fail(error) : run(index + 1));
            try {
              Promise.resolve(handler(nodeRequest, res, next)).catch(fail);
            } catch (error) {
              fail(error);
            }
          };
          run(0);
        });
      }
      return fallthrough ? null : notFound(request);
    },
  };
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    router[method] = (pattern, ...handlers) => {
      routes.push({ method: method.toUpperCase(), ...routePattern(pattern), handlers });
      return router;
    };
  }
  return router;
}

module.exports = { createBunRouter, staticDirectory, staticResponse, notFound, json, readJson };
