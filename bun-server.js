'use strict';

const path = require('node:path');
const { createFaceRoutes } = require('./lib/faceRoutes');
const { createTiktokRoutes } = require('./lib/tiktokRoutes');
const {
  createBunRouter,
  staticDirectory,
  staticResponse,
  staticFileResponse,
  notFound,
  json,
  readJson,
} = require('./lib/bunRouter');
const { faceRouteOptions, getSidebarCounts, tiktokRouteOptions } = require('./server');
const {
  createServerRoutes,
  serverMounts,
  authorizeRequest,
  authorizeMediaPath,
} = require('./lib/serverRoutes');
const { sendResult, responseAdapter } = require('./lib/httpTransport');
const { createHttpAuth } = require('./lib/httpAuth');
const { createPersistencePathGuard } = require('./lib/mediaPath');
const { DATA_DIR } = require('./lib/sqliteStore');
const logger = require('./lib/logger');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8012);
const MEDIA_DIR = process.env.ROLLCALL_MEDIA_DIR || null;
const httpAuth = createHttpAuth();
const AUTH_TOKEN = httpAuth.token;
const AUTH_CONFIGURED = httpAuth.configured;
// Bun's own default, set explicitly so the handler can restore it below.
const IDLE_TIMEOUT_SECONDS = 10;
function createHandler() {
  const persistencePathGuard = createPersistencePathGuard(MEDIA_DIR, DATA_DIR);
  const core = createServerRoutes({
    routerFactory: createBunRouter,
    auth: httpAuth,
    mediaDir: MEDIA_DIR,
    getSidebarCounts,
  });
  const mounts = serverMounts(MEDIA_DIR, path.join(__dirname, 'public')).map((mount) => ({
    ...mount,
    router:
      mount.kind === 'tiktok'
        ? createTiktokRoutes({ ...tiktokRouteOptions(), routerFactory: createBunRouter })
        : mount.kind === 'media'
          ? createFaceRoutes({
              ...faceRouteOptions(),
              routerFactory: createBunRouter,
              staticFactory: staticDirectory,
            })
          : null,
  }));
  return async (request, server) => {
    const start = performance.now();
    // Long routes (/tiktok/download-favorites, /refresh-meta) write nothing
    // until they finish, and Bun closes a bodyless request that stays silent
    // past idleTimeout. Lift the limit while the handler runs and restore it
    // before responding, so idle keep-alive connections are still reaped.
    server.timeout(request, 0);
    let response;
    try {
      const pathname = new URL(request.url).pathname;
      const routePath = pathname.toLowerCase();
      const parsed = await readJson(request);
      response = parsed.error || (await core.dispatch(request, server, '', true));
      if (!response) {
        for (const mount of mounts) {
          if (
            mount.prefix !== '/' &&
            routePath !== mount.prefix &&
            !routePath.startsWith(mount.prefix + '/')
          )
            continue;
          const denied =
            mount.protected &&
            authorizeRequest(httpAuth, request.headers, request.method, {
              csrf: mount.csrf !== false,
            });
          if (denied)
            response = await new Promise((resolve) => sendResult(responseAdapter(resolve), denied));
          else if (mount.router)
            response = await mount.router.dispatch(request, server, mount.prefix);
          else if (['GET', 'HEAD'].includes(request.method)) {
            const relative =
              mount.prefix === '/'
                ? pathname === '/'
                  ? '/index.html'
                  : pathname
                : pathname.slice(mount.prefix.length);
            if (mount.vault) {
              const result = authorizeMediaPath(
                httpAuth,
                request.headers,
                mount.root,
                relative,
                persistencePathGuard,
              );
              response = result.denied
                ? await new Promise((resolve) =>
                    sendResult(responseAdapter(resolve), result.denied),
                  )
                : staticFileResponse(result.target.absolute);
            } else response = await staticResponse(mount.root, relative);
          }
          if (response || mount.prefix !== '/') break;
        }
      }
      response ||= notFound(request);
    } catch (error) {
      logger.error(`request failed: ${error.stack || error.message}`);
      response = json({ error: 'internal server error' }, 500);
    }
    logger.info(
      `${request.method} ${new URL(request.url).pathname} ${response.status} ${(performance.now() - start).toFixed(1)}ms`,
    );
    server.timeout(request, IDLE_TIMEOUT_SECONDS);
    return response;
  };
}

function start() {
  if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !AUTH_TOKEN && !AUTH_CONFIGURED) {
    throw new Error(`Refusing to bind to ${HOST} without browser or token auth configured`);
  }
  const server = Bun.serve({
    hostname: HOST,
    port: PORT,
    // Multipart is streamed into Formidable and retains its 50-file / 1-GiB
    // per-file limits. JSON has a separate 1-MiB limit in readJson().
    maxRequestBodySize: 50 * 1024 * 1024 * 1024,
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    fetch: createHandler(),
  });
  logger.info(`Rollcall standalone server listening on ${HOST}:${server.port} (Bun)`);
  if (!AUTH_TOKEN && !AUTH_CONFIGURED)
    logger.warn('No browser or token auth configured — routes are unauthenticated.');
  if (!MEDIA_DIR)
    logger.warn('ROLLCALL_MEDIA_DIR not set — face-indexing API and UI are disabled.');
  return server;
}

module.exports = { createHandler, start };
