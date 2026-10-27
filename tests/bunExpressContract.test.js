'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const AUTH_TOKEN = 'bun-express-contract-token';
const PASSWORD_HASH =
  'scrypt$131072$8$1$AQEBAQEBAQEBAQEBAQEBAQ$6bHynk0Kfuo1B8ocxCLEgrE144x6-SiXACNcjijD3dk';
let ONE_PIXEL_PNG;

beforeAll(async () => {
  ONE_PIXEL_PNG = await sharp({
    create: {
      width: 9,
      height: 9,
      channels: 3,
      background: { r: 52, g: 104, b: 156 },
    },
  })
    .png()
    .toBuffer();
});

function freePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const port = listener.address().port;
      listener.close(() => resolve(port));
    });
  });
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-route-contract-'));
  const mediaDir = path.join(root, 'media');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(mediaDir);
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(mediaDir, 'contract.jpg'), 'contract-media-file');
  fs.utimesSync(
    path.join(mediaDir, 'contract.jpg'),
    new Date(1700000000e3),
    new Date(1700000000e3),
  );
  fs.writeFileSync(
    path.join(dataDir, 'rollcall-index.json'),
    JSON.stringify({
      version: 2,
      model: 'buffalo_l',
      dim: 512,
      indexed: [],
      indexedUrls: [],
      faces: [],
      persons: [
        {
          id: 'contract-person',
          name: 'Contract Person',
          nameSource: 'manual',
          mediaUrls: ['/media-files/contract.jpg'],
          centroid: new Array(512).fill(0.25),
          faceCount: 1,
          sourceHandles: [],
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(dataDir, 'media-meta.json'),
    JSON.stringify({
      'contract.jpg': { createdAt: 1700000000, description: 'contract #fixture' },
      'existing-tiktok.mp4': {
        sourceUrl: 'https://www.tiktok.com/@target/video/1234567890',
      },
    }),
  );
  return { root, mediaDir, dataDir };
}

function startServer(runtime, fixture, port, tikwmApiUrl, vaultEnabled = false) {
  const executable = runtime === 'bun' ? 'bun' : process.versions.bun ? 'node' : process.execPath;
  const child = spawn(executable, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      ROLLCALL_DATA_DIR: fixture.dataDir,
      ROLLCALL_MEDIA_DIR: fixture.mediaDir,
      ROLLCALL_SIDECAR_URL: 'http://127.0.0.1:9',
      INDEXER_AUTH_TOKEN: AUTH_TOKEN,
      ROLLCALL_AUTH_PASSWORD_HASH: PASSWORD_HASH,
      ROLLCALL_VAULT_PASSWORD_HASH: vaultEnabled ? PASSWORD_HASH : '',
      ROLLCALL_SESSION_SECRET: 'bun-express-contract-session-secret',
      TIKWM_API_KEY: 'contract-test-api-key',
      TIKWM_API_BASE_URL: tikwmApiUrl,
      TIKTOK_WEB_BASE_URL: `${tikwmApiUrl}/web`,
      TIKTOK_API_BASE_URL: `${tikwmApiUrl}/mobile`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk.toString()));
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));
  return { child, output, baseUrl: `http://127.0.0.1:${port}` };
}

function startTikwmStub() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const sendJson = (body) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(body));
    };

    if (url.pathname === '/web/@target') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(
        `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">${JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.user-detail': {
              userInfo: {
                user: {
                  id: 'target-id',
                  secUid: 'target-sec',
                  uniqueId: 'target',
                  nickname: 'Contract Target',
                  signature: 'Fixture profile',
                },
                stats: { followerCount: 12, followingCount: 3, heartCount: 45, videoCount: 1 },
              },
            },
          },
        })}</script>`,
      );
      return;
    }

    if (url.pathname === '/mobile/aweme/v1/user/profile/other/') {
      sendJson({
        status_code: 0,
        user: {
          id: 'target-id',
          secUid: 'target-sec',
          uniqueId: 'target',
          nickname: 'Contract Target',
          followerCount: 12,
          followingCount: 3,
          heartCount: 45,
          videoCount: 1,
        },
      });
      return;
    }

    if (url.pathname === '/mobile/aweme/v1/aweme/post/') {
      sendJson({
        status_code: 0,
        aweme_list: [
          {
            aweme_id: '1234567890',
            desc: 'Contract video',
            create_time: 1700000000,
            duration: 8,
            video: { play_addr: { url_list: ['https://cdn.example.invalid/video.mp4'] } },
            author: { uniqueId: 'target', nickname: 'Contract Target' },
            statistics: { play_count: 100, digg_count: 10 },
          },
        ],
        has_more: 0,
        cursor: 1,
      });
      return;
    }

    response.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/user/info') {
      sendJson({ code: 0, data: { user: { id: 'target-id' } } });
    } else if (url.pathname === '/user/following') {
      sendJson({
        code: 0,
        data: {
          followings: [
            { id: 'followed-id', unique_id: 'target', sec_uid: 'target-sec', nickname: 'Target' },
          ],
          hasMore: false,
          total: 1,
        },
      });
    } else if (url.pathname === '/user/posts') {
      sendJson({
        code: 0,
        data: {
          videos: [
            {
              video_id: '1234567890',
              title: 'Contract video',
              create_time: 1700000000,
              duration: 8,
              play: 'https://cdn.example.invalid/video.mp4',
              author: { id: 'target-id', unique_id: 'target', nickname: 'Contract Target' },
              play_count: 100,
              digg_count: 10,
            },
          ],
          hasMore: false,
          cursor: 1,
        },
      });
    } else {
      response.statusCode = 404;
      sendJson({ error: 'unexpected contract-stub path', path: url.pathname });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}`,
      });
    });
  });
}

async function waitForServer(server) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (server.child.exitCode !== null) {
      throw new Error(`${server.baseUrl} exited: ${server.output.join('')}`);
    }
    try {
      if ((await fetch(`${server.baseUrl}/api/auth/status`)).ok) return;
    } catch {
      // The listener may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${server.baseUrl} did not start: ${server.output.join('')}`);
}

async function waitForIndexIdle(server) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const response = await fetch(`${server.baseUrl}/api/media/index-status`, {
      headers: { 'X-Indexer-Token': AUTH_TOKEN },
    });
    if (response.ok && !(await response.json()).running) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${server.baseUrl} indexing did not settle: ${server.output.join('')}`);
}

async function waitForDuplicateScan(server) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const response = await fetch(`${server.baseUrl}/api/media/duplicates/status`, {
      headers: { 'X-Indexer-Token': AUTH_TOKEN },
    });
    if (response.ok && (await response.json()).state !== 'running') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${server.baseUrl} duplicate scan did not settle: ${server.output.join('')}`);
}

function normalize(value, key = '') {
  if (key === 'importJobId' && typeof value === 'string') return '<import-id>';
  if (key === 'arrivedAt' && typeof value === 'number') return '<arrival-time>';
  if (
    (key === 'id' || key === 'vaultId') &&
    typeof value === 'string' &&
    value.startsWith('vault_')
  )
    return '<vault-id>';
  if (
    key === 'url' &&
    typeof value === 'string' &&
    /^\/media-files\/contract-upload-[0-9a-f-]{36}\.png$/.test(value)
  ) {
    return '/media-files/<generated-upload>.png';
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'sidecarError') result[key] = '<runtime-specific error>';
    else if (key === 'startedAt' || key === 'finishedAt' || key === 'scannedAt')
      result[key] = '<timestamp>';
    else result[key] = normalize(item, key);
  }
  return result;
}

function normalizeCookies(headers) {
  const cookies = headers.getSetCookie?.() || [headers.get('set-cookie')].filter(Boolean);
  return cookies.map((cookie) =>
    cookie.replace(/(rollcall_session|rollcall_csrf)=[^;]*/, '$1=<value>'),
  );
}

async function capture(baseUrl, probe) {
  const headers = new Headers(probe.headers || {});
  if (probe.token) headers.set('X-Indexer-Token', AUTH_TOKEN);
  let body = probe.body;
  if (probe.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(probe.json);
  }
  if (probe.form) {
    const form = new FormData();
    for (let index = 0; index < (probe.fileCount || 0); index++) {
      form.append(
        'files',
        new Blob([ONE_PIXEL_PNG], { type: 'image/png' }),
        probe.fileName || `contract-${index}.png`,
      );
    }
    body = form;
  }
  const response = await fetch(`${baseUrl}${probe.path}`, {
    method: probe.method || 'GET',
    headers,
    body,
    redirect: 'manual',
  });
  const raw = Buffer.from(await response.arrayBuffer());
  // Express's default parser error page and Bun's bounded JSON parser use
  // different error representations. The shared contract here is the HTTP
  // status; the standalone Bun-specific suite checks its JSON error body.
  if (probe.statusOnly) return { status: response.status };
  const contentType = response.headers.get('content-type') || '';
  let responseBody = raw.toString('utf8');
  if (contentType.toLowerCase().includes('application/json') && responseBody) {
    responseBody = normalize(JSON.parse(responseBody));
  }
  const comparable = {
    status: response.status,
    contentType: contentType.toLowerCase().replace(/\s*;\s*/g, '; '),
    body: responseBody,
  };
  for (const name of ['location', 'cache-control', 'retry-after']) {
    const value = response.headers.get(name);
    if (value !== null) comparable[name] = value;
  }
  const cookies = normalizeCookies(response.headers);
  if (cookies.length) comparable.cookies = cookies;
  return comparable;
}

async function createSession(baseUrl) {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'fixture-password' }),
  });
  const cookie = response.headers.get('set-cookie') || '';
  const session = cookie.match(/rollcall_session=([^;,]+)/)?.[1];
  const csrf = cookie.match(/rollcall_csrf=([^;,]+)/)?.[1];
  if (!response.ok || !session || !csrf) throw new Error('Browser session login failed');
  return { cookie: `rollcall_session=${session}; rollcall_csrf=${csrf}`, csrf };
}

describe('Bun and Express standalone route contracts', () => {
  it('gates face crops, person references, and direct cached grid thumbnails while Vault is locked', async () => {
    const tikwmStub = await startTikwmStub();
    const fixtures = [makeFixture(), makeFixture()];
    for (const fixture of fixtures) {
      fs.writeFileSync(path.join(fixture.mediaDir, 'secret.png'), ONE_PIXEL_PNG);
      fs.writeFileSync(path.join(fixture.mediaDir, 'public.png'), ONE_PIXEL_PNG);
      fs.mkdirSync(path.join(fixture.dataDir, '.rollcall'), { recursive: true });
      fs.writeFileSync(path.join(fixture.dataDir, '.rollcall', 'face-secret.jpg'), 'private crop');
      fs.writeFileSync(path.join(fixture.dataDir, '.rollcall', 'face-public.jpg'), 'public crop');
      fs.writeFileSync(
        path.join(fixture.dataDir, '.rollcall', 'vault-person.jpg'),
        'private cover',
      );
      const indexPath = path.join(fixture.dataDir, 'rollcall-index.json');
      const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      index.faces = [
        {
          id: 'face-secret',
          mediaUrl: '/media-files/secret.png',
          cropUrl: '/api/media/face/face-secret.jpg',
          personId: 'vault-person',
          qualityScore: 0.99,
          embedding: new Array(512).fill(0.1),
        },
        {
          id: 'face-public',
          mediaUrl: '/media-files/contract.jpg',
          cropUrl: '/api/media/face/face-public.jpg',
          personId: 'vault-person',
          qualityScore: 0.8,
          embedding: new Array(512).fill(0.2),
          sourceHandle: 'publichandle',
        },
      ];
      index.persons.push({
        id: 'vault-person',
        name: '@hiddenhandle',
        nameSource: 'handle',
        faceUrl: '/api/media/face/vault-person.jpg',
        mediaUrls: ['/media-files/secret.png', '/media-files/contract.jpg'],
        faceCount: 2,
        pinnedCoverFaceId: 'face-secret',
        centroid: new Array(512).fill(0.25),
        sourceHandles: ['hiddenhandle', 'publichandle'],
      });
      index.persons.push({
        id: 'vault-only-person',
        name: 'Hidden Handle',
        nameSource: 'handle',
        identityHandle: 'hiddenhandle',
        sourceHandles: ['hiddenhandle'],
        mediaUrls: ['/media-files/secret.png'],
        faceCount: 1,
        centroid: new Array(512).fill(0.3),
      });
      index.faces.push({
        id: 'face-vault-only',
        mediaUrl: '/media-files/secret.png',
        cropUrl: '/api/media/face/face-secret.jpg',
        personId: 'vault-only-person',
        qualityScore: 0.99,
        embedding: new Array(512).fill(0.4),
        sourceHandle: 'hiddenhandle',
      });
      index.favorites = ['/media-files/secret.png', '/media-files/contract.jpg'];
      fs.writeFileSync(indexPath, JSON.stringify(index));
      fs.writeFileSync(
        path.join(fixture.dataDir, 'media-meta.json'),
        JSON.stringify({
          'secret.png': { authorHandle: 'target', description: 'private metadata' },
          'contract.jpg': { authorHandle: 'publichandle' },
        }),
      );
      fs.writeFileSync(
        path.join(fixture.dataDir, 'vault.json'),
        JSON.stringify({
          version: 1,
          items: {
            secret: {
              id: 'secret',
              storageName: 'secret.png',
              originalName: 'secret.png',
              type: 'image',
              size: ONE_PIXEL_PNG.length,
              sha256: 'a'.repeat(64),
              uploadedAt: 1,
              deletedAt: null,
              indexStatus: 'indexed',
              indexError: null,
            },
          },
        }),
      );
    }
    const servers = await Promise.all(
      fixtures.map(async (fixture, index) =>
        startServer(index ? 'bun' : 'node', fixture, await freePort(), tikwmStub.url, true),
      ),
    );
    try {
      await Promise.all(servers.map(waitForServer));
      for (const server of servers) {
        const headers = { 'X-Indexer-Token': AUTH_TOKEN };
        const get = (url, options = {}) =>
          fetch(server.baseUrl + url, {
            ...options,
            headers: { ...headers, ...options.headers },
            redirect: 'manual',
          });
        expect((await get('/api/media/face/face-secret.jpg')).status).toBe(403);
        expect((await get('/api/media/face/vault-person.jpg')).status).toBe(403);
        expect((await get('/api/media/face/face-public.jpg')).status).toBe(200);

        const person = await (await get('/api/media/persons/vault-person')).json();
        expect(person.faceUrl).toBe('/api/media/face/face-public.jpg');
        expect(person.faces.map((face) => face.id)).toEqual(['face-public']);
        expect(person.files.map((file) => file.url)).toEqual(['/media-files/contract.jpg']);
        const persons = await (await get('/api/media/persons')).json();
        expect(persons.persons.find((item) => item.id === 'vault-person').mediaUrls).not.toContain(
          '/media-files/secret.png',
        );
        expect(persons.persons.some((item) => item.id === 'vault-only-person')).toBe(false);
        const names = await (await get('/api/media/persons-names')).json();
        expect(names.persons.some((item) => item.id === 'vault-only-person')).toBe(false);
        expect(names.persons.find((item) => item.id === 'vault-person').name).toBe('Person');
        const mixedDetail = await (await get('/api/media/persons/vault-person')).json();
        expect(mixedDetail.count).toBe(1);
        expect(mixedDetail.sourceHandles).toEqual(['publichandle']);
        expect(mixedDetail.faces[0]).not.toHaveProperty('sourceHandle');
        expect((await get('/api/media/media-faces?url=%2Fmedia-files%2Fsecret.png')).status).toBe(
          200,
        );
        expect(
          await (await get('/api/media/media-faces?url=%2Fmedia-files%2Fsecret.png')).json(),
        ).toEqual({ persons: [] });
        const publicAssociations = await (
          await get('/api/media/media-faces?url=%2Fmedia-files%2Fcontract.jpg')
        ).json();
        expect(publicAssociations.persons[0]).not.toHaveProperty('sourceHandles');
        const coverage = await (await get('/api/media/face-coverage')).json();
        expect(coverage.indexed).not.toContain('/media-files/secret.png');
        expect(coverage.detected).not.toContain('/media-files/secret.png');
        const favorites = await (await get('/api/media/favorites')).json();
        expect(favorites.favorites).toEqual(['/media-files/contract.jpg']);
        const favoriteMedia = await (await get('/api/media/favorites/media')).json();
        expect(favoriteMedia.media.map((item) => item.url)).toEqual(['/media-files/contract.jpg']);
        const lockedStatus = await (await get('/api/media/index-status')).json();
        expect(lockedStatus.total).toBeNull();
        const lockedStorage = await (await get('/api/media/storage-stats')).json();
        expect(lockedStorage.mediaBytes).toBe(
          Buffer.byteLength('contract-media-file') + ONE_PIXEL_PNG.length,
        );
        expect((await get('/api/media/duplicates/status')).status).toBe(403);
        expect((await get('/api/media/duplicates/scan', { method: 'POST' })).status).toBe(403);
        const following = await (await get('/tiktok/following?username=contract&count=1')).json();
        expect(following.users[0].inLibrary).toBe(false);
        const sidebar = await (await get('/api/sidebar-counts')).json();
        expect(sidebar.unknown).toBe(0);
        const duplicateSuggestions = await (await get('/api/media/duplicate-persons')).json();
        expect(
          duplicateSuggestions.suggestions.some(
            ({ personA, personB }) =>
              personA.id === 'vault-person' || personB.id === 'vault-person',
          ),
        ).toBe(false);

        expect((await get('/api/media/thumb/secret.png')).status).toBe(403);
        const publicThumb = await get('/api/media/thumb/public.png');
        expect(publicThumb.status).toBe(302);
        expect(publicThumb.headers.get('location')).toContain('?source=public.png');
        expect((await get(publicThumb.headers.get('location'))).status).toBe(200);

        const unlock = await get('/api/vault/unlock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'fixture-password' }),
        });
        expect(unlock.status).toBe(200);
        const cookie = unlock.headers.getSetCookie()[0].split(';')[0];
        const unlockedPersons = await (
          await get('/api/media/persons', { headers: { Cookie: cookie } })
        ).json();
        expect(unlockedPersons.persons.some((item) => item.id === 'vault-only-person')).toBe(true);
        const unlockedFavorites = await (
          await get('/api/media/favorites', { headers: { Cookie: cookie } })
        ).json();
        expect(unlockedFavorites.favorites).toContain('/media-files/secret.png');
        const privateThumb = await get('/api/media/thumb/secret.png', {
          headers: { Cookie: cookie },
        });
        expect(privateThumb.status).toBe(302);
        const privateThumbUrl = privateThumb.headers.get('location');
        expect((await get(privateThumbUrl, { headers: { Cookie: cookie } })).status).toBe(200);
        expect((await get(privateThumbUrl)).status).toBe(403);
        expect((await get(privateThumbUrl.split('?')[0])).status).toBe(403);
        expect(
          (
            await get(
              '/api/media/media-thumbs/' +
                privateThumbUrl.split('/').pop().split('?')[0] +
                '?source=contract.jpg',
            )
          ).status,
        ).toBe(400);
      }
    } finally {
      for (const server of servers) server.child.kill('SIGTERM');
      for (const fixture of fixtures) fs.rmSync(fixture.root, { recursive: true, force: true });
      tikwmStub.server.close();
    }
  }, 90000);

  it('authorizes the resolved Vault file for static, thumbnail, and adoption paths', async () => {
    const fixtures = [makeFixture(), makeFixture()];
    for (const fixture of fixtures) {
      fs.mkdirSync(path.join(fixture.mediaDir, 'nested'));
      fs.writeFileSync(path.join(fixture.mediaDir, 'secret.png'), ONE_PIXEL_PNG);
      fs.writeFileSync(path.join(fixture.mediaDir, 'nested', 'visible.png'), ONE_PIXEL_PNG);
      fs.writeFileSync(path.join(fixture.mediaDir, 'new.png'), ONE_PIXEL_PNG);
      fs.writeFileSync(path.join(fixture.mediaDir, 'percent%name.png'), ONE_PIXEL_PNG);
      fs.writeFileSync(path.join(fixture.root, 'outside.png'), ONE_PIXEL_PNG);
      fs.symlinkSync('secret.png', path.join(fixture.mediaDir, 'secret-alias.png'));
      fs.linkSync(
        path.join(fixture.mediaDir, 'secret.png'),
        path.join(fixture.mediaDir, 'secret-hardlink.png'),
      );
      fs.symlinkSync('new.png', path.join(fixture.mediaDir, 'new-alias.png'));
      fs.symlinkSync(
        path.join(fixture.root, 'outside.png'),
        path.join(fixture.mediaDir, 'outside.png'),
      );
      fs.writeFileSync(
        path.join(fixture.dataDir, 'vault.json'),
        JSON.stringify({
          version: 1,
          items: {
            legacy: {
              id: 'legacy',
              storageName: 'nested/../secret.png',
              originalName: 'secret.png',
              type: 'image',
              size: ONE_PIXEL_PNG.length,
              sha256: 'a'.repeat(64),
              uploadedAt: 1,
              deletedAt: null,
              indexStatus: 'indexed',
              indexError: null,
            },
          },
        }),
      );
    }
    const servers = await Promise.all(
      fixtures.map(async (fixture, index) =>
        startServer(index ? 'bun' : 'node', fixture, await freePort(), 'http://127.0.0.1:9', true),
      ),
    );
    try {
      await Promise.all(servers.map(waitForServer));
      for (const server of servers) {
        const headers = { 'X-Indexer-Token': AUTH_TOKEN };
        const get = (url, options = {}) =>
          fetch(server.baseUrl + url, {
            ...options,
            headers: { ...headers, ...options.headers },
            redirect: 'manual',
          });
        for (const url of [
          '/media-files/secret.png',
          '/MEDIA-FILES/secret.png',
          '/media-files/secret-alias.png',
          '/media-files/secret-hardlink.png',
        ]) {
          expect((await get(url)).status).toBe(403);
          expect((await get(url, { method: 'HEAD' })).status).toBe(403);
        }
        for (const url of [
          '/media-files/nested%2F..%2Fsecret.png',
          '/api/media/thumb/nested%2F..%2Fsecret.png',
          '/media-files/outside.png',
          '/api/media/thumb/outside.png',
        ])
          expect({ url, status: (await get(url)).status }).toEqual({ url, status: 400 });
        expect((await get('/api/media/thumb/secret-alias.png')).status).toBe(403);
        expect((await get('/media-files/nested%2Fvisible.png')).status).toBe(200);
        expect((await get('/api/media/thumb/nested%2Fvisible.png')).status).toBe(302);
        expect((await get('/api/media/thumb/percent%25name.png')).status).toBe(302);
        const adopt = await get('/api/media/vault/adopt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            urls: [
              '/media-files/new-alias.png',
              '/media-files/outside.png',
              '/media-files/nested%2F..%2Fsecret.png',
            ],
          }),
        });
        const adopted = await adopt.json();
        expect(adopted.adopted.map((item) => item.url)).toEqual(['/media-files/new.png']);
        expect(adopted.skipped).toHaveLength(2);
        expect((await get('/media-files/new.png')).status).toBe(403);
        const unlock = await get('/api/vault/unlock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'fixture-password' }),
        });
        expect(unlock.status).toBe(200);
        const cookie = unlock.headers.getSetCookie()[0].split(';')[0];
        expect((await get('/media-files/secret.png', { headers: { Cookie: cookie } })).status).toBe(
          200,
        );
      }
    } finally {
      for (const server of servers) server.child.kill('SIGTERM');
      for (const fixture of fixtures) fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }, 90000);

  test('matches safe route responses for the same fixture and requests', async () => {
    const expressFixture = makeFixture();
    const bunFixture = makeFixture();
    const tikwmStub = await startTikwmStub();
    const expressPort = await freePort();
    const express = startServer('node', expressFixture, expressPort, tikwmStub.url);
    const bunPort = await freePort();
    const bun = startServer('bun', bunFixture, bunPort, tikwmStub.url);
    const results = [];
    const probes = [
      { path: '/health' },
      { path: '/health', method: 'HEAD' },
      { path: '/api/auth/status' },
      { path: '/API/AUTH/STATUS' },
      { path: '/api/auth/login', method: 'POST', json: { password: 'wrong-password' } },
      { path: '/api/auth/logout', method: 'POST', token: true },
      { path: '/api/media/persons' },
      { path: '/tiktok/download-history' },
      { path: '/', token: false },
      { path: '/app.js', token: false },
      { path: '/app.js', method: 'HEAD', token: false },
      { path: '/missing-static-file', token: false },
      { path: '/api/media/persons', token: true },
      { path: '/API/MEDIA/PERSONS', token: true },
      { path: '/api/media/persons-names', token: true },
      { path: '/api/media/collections', token: true },
      { path: '/api/media/collections?withCounts=1', token: true },
      { path: '/api/media/media-faces?url=%2Fmedia-files%2Fcontract.jpg', token: true },
      { path: '/api/media/media-faces?url=a&url=b', token: true },
      { path: '/api/media/duplicate-persons', token: true },
      { path: '/api/media/persons?search=Contract&minCount=1&sort=latest', token: true },
      { path: '/api/media/persons?search=a&search=b', token: true },
      { path: '/api/media/persons?sort=invalid', token: true },
      { path: '/api/media/persons/contract-person', token: true },
      { path: '/api/media/persons/missing-person', token: true },
      { path: '/api/media/face-coverage', token: true },
      { path: '/api/media/index-status', token: true },
      { path: '/api/media/storage-stats', token: true },
      { path: '/api/media/media-list', token: true },
      { path: '/api/media/media-list?coverage=unscanned&sort=name', token: true },
      { path: '/api/media/media-list?coverage=invalid', token: true },
      { path: '/api/media/tags', token: true },
      { path: '/api/media/duplicates/status', token: true },
      { path: '/api/media/vault/items', token: true },
      { path: '/api/media/vault/items?deleted=invalid', token: true },
      { path: '/api/media/favorites', token: true },
      { path: '/api/media/favorites/media', token: true },
      { path: '/api/media/thumb/missing.jpg', token: true },
      { path: '/media-files/contract.jpg', token: true },
      { path: '/media-files/contract.jpg', method: 'HEAD', token: true },
      { path: '/media-files/missing.jpg', token: true },
      { path: '/tiktok/download-profile/status', token: true },
      { path: '/tiktok/download-history', token: true },
      { path: '/tiktok/following?username=contract&count=1', token: true },
      { path: '/tiktok/profile-summary/target', token: true },
      { path: '/tiktok/profile/target', token: true },
      {
        path: '/tiktok/resolve',
        method: 'POST',
        token: true,
        json: { url: 'https://www.tiktok.com/@target/video/1234567890', quality: 'hd' },
      },
      {
        path: '/tiktok/download-profile',
        method: 'POST',
        token: true,
        json: { username: 'target', limit: 1 },
      },
      { path: '/tiktok/resolve', method: 'POST', token: true, json: {} },
      {
        path: '/tiktok/resolve',
        method: 'POST',
        token: true,
        headers: { 'Content-Type': 'application/json' },
        body: '{',
        statusOnly: true,
      },
      {
        path: '/tiktok/resolve',
        method: 'POST',
        token: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'x'.repeat(1024 * 1024) }),
        statusOnly: true,
      },
      { path: '/tiktok/download', method: 'POST', token: true, json: {} },
      { path: '/tiktok/refresh-meta', method: 'POST', token: true, json: {} },
      { path: '/tiktok/download-profile', method: 'POST', token: true, json: {} },
      { path: '/tiktok/download-favorites', method: 'POST', token: true, json: {} },
      { path: '/api/media/collections', method: 'POST', token: true, json: {} },
      { path: '/api/media/collections/missing', method: 'PUT', token: true, json: {} },
      { path: '/api/media/collections/missing', method: 'DELETE', token: true },
      {
        path: '/api/media/duplicate-persons/dismiss',
        method: 'POST',
        token: true,
        json: {},
      },
      { path: '/api/media/media', method: 'DELETE', token: true, json: {} },
      { path: '/api/media/batch', method: 'DELETE', token: true, json: {} },
      { path: '/api/media/vault/adopt', method: 'POST', token: true, json: { urls: [] } },
      {
        path: '/api/media/vault/items/missing/restore',
        method: 'POST',
        token: true,
        json: {},
      },
      { path: '/api/media/persons/missing', method: 'PATCH', token: true, json: {} },
      { path: '/api/media/persons/missing', method: 'DELETE', token: true },
      { path: '/api/media/faces/missing', method: 'PATCH', token: true, json: {} },
      { path: '/api/media/faces/missing', method: 'DELETE', token: true },
      { path: '/api/media/favorites', method: 'POST', token: true, json: {} },
      { path: '/api/media/upload', method: 'POST', token: true, form: true },
      { path: '/tiktok/resolve', method: 'GET', token: true },
    ];

    try {
      await Promise.all([waitForServer(express), waitForServer(bun)]);
      for (const probe of probes) {
        const [expressResult, bunResult] = await Promise.all([
          capture(express.baseUrl, probe),
          capture(bun.baseUrl, probe),
        ]);
        results.push({ probe: `${probe.method || 'GET'} ${probe.path}`, expressResult, bunResult });
      }

      const validLoginProbe = {
        path: '/api/auth/login',
        method: 'POST',
        json: { password: 'fixture-password' },
      };
      const [expressLogin, bunLogin] = await Promise.all([
        capture(express.baseUrl, validLoginProbe),
        capture(bun.baseUrl, validLoginProbe),
      ]);
      results.push({
        probe: 'POST /api/auth/login (valid password)',
        expressResult: expressLogin,
        bunResult: bunLogin,
      });

      const [expressSession, bunSession] = await Promise.all([
        createSession(express.baseUrl),
        createSession(bun.baseUrl),
      ]);
      for (const path of ['/api/auth/status', '/api/media/persons']) {
        const [expressResult, bunResult] = await Promise.all([
          capture(express.baseUrl, { path, headers: { Cookie: expressSession.cookie } }),
          capture(bun.baseUrl, { path, headers: { Cookie: bunSession.cookie } }),
        ]);
        results.push({ probe: `session GET ${path}`, expressResult, bunResult });
      }
      for (const headers of [
        {},
        { 'X-Rollcall-CSRF': 'wrong-token' },
        { 'X-Rollcall-CSRF': expressSession.csrf },
      ]) {
        const bunHeaders = {
          ...headers,
          ...(headers['X-Rollcall-CSRF'] === expressSession.csrf
            ? { 'X-Rollcall-CSRF': bunSession.csrf }
            : {}),
        };
        const [expressResult, bunResult] = await Promise.all([
          capture(express.baseUrl, {
            path: '/api/media/favorites',
            method: 'POST',
            headers: { Cookie: expressSession.cookie, ...headers },
            json: {},
          }),
          capture(bun.baseUrl, {
            path: '/api/media/favorites',
            method: 'POST',
            headers: { Cookie: bunSession.cookie, ...bunHeaders },
            json: {},
          }),
        ]);
        results.push({
          probe: `session POST /api/media/favorites ${JSON.stringify(headers)}`,
          expressResult,
          bunResult,
        });
      }

      const mutations = [
        {
          path: '/api/media/favorites',
          method: 'POST',
          token: true,
          json: { url: '/media-files/contract.jpg' },
        },
        {
          path: '/api/media/persons/contract-person',
          method: 'PATCH',
          token: true,
          json: { name: 'Renamed Contract Person' },
        },
        {
          path: '/api/media/media',
          method: 'DELETE',
          token: true,
          json: { url: '/media-files/contract.jpg' },
        },
        { path: '/api/media/index-faces', method: 'POST', token: true, json: {} },
      ];
      for (const probe of mutations) {
        const [expressResult, bunResult] = await Promise.all([
          capture(express.baseUrl, probe),
          capture(bun.baseUrl, probe),
        ]);
        results.push({
          probe: `${probe.method} ${probe.path} (mutation)`,
          expressResult,
          bunResult,
        });
      }

      for (const probe of [
        { path: '/api/media/favorites', token: true },
        { path: '/api/media/persons/contract-person', token: true },
        { path: '/api/media/persons', token: true },
        { path: '/api/media/media-list', token: true },
      ]) {
        const [expressResult, bunResult] = await Promise.all([
          capture(express.baseUrl, probe),
          capture(bun.baseUrl, probe),
        ]);
        results.push({
          probe: `${probe.method || 'GET'} ${probe.path} (after mutations)`,
          expressResult,
          bunResult,
        });
      }

      const tooManyFilesProbe = {
        path: '/api/media/upload',
        method: 'POST',
        token: true,
        form: true,
        fileCount: 51,
        statusOnly: true,
      };
      const [tooManyExpress, tooManyBun] = await Promise.all([
        capture(express.baseUrl, tooManyFilesProbe),
        capture(bun.baseUrl, tooManyFilesProbe),
      ]);
      results.push({
        probe: 'POST /api/media/upload (51-file limit)',
        expressResult: tooManyExpress,
        bunResult: tooManyBun,
      });
      expect(tooManyExpress.status).toBe(400);
      expect(tooManyBun.status).toBe(400);
      expect(
        fs
          .readdirSync(expressFixture.mediaDir)
          .filter((name) => name.startsWith('.rollcall-upload-')),
      ).toEqual([]);
      expect(
        fs.readdirSync(bunFixture.mediaDir).filter((name) => name.startsWith('.rollcall-upload-')),
      ).toEqual([]);

      const uploadProbe = {
        path: '/api/media/upload',
        method: 'POST',
        token: true,
        form: true,
        fileCount: 1,
        fileName: 'contract-upload.png',
      };
      const [uploadedExpress, uploadedBun] = await Promise.all([
        capture(express.baseUrl, uploadProbe),
        capture(bun.baseUrl, uploadProbe),
      ]);
      results.push({
        probe: 'POST /api/media/upload (successful upload)',
        expressResult: uploadedExpress,
        bunResult: uploadedBun,
      });
      expect(uploadedExpress.status).toBe(201);
      expect(uploadedBun.status).toBe(201);
      await Promise.all([waitForIndexIdle(express), waitForIndexIdle(bun)]);

      const duplicateUploadResults = await Promise.all([
        capture(express.baseUrl, uploadProbe),
        capture(bun.baseUrl, uploadProbe),
      ]);
      results.push({
        probe: 'POST /api/media/upload (duplicate file)',
        expressResult: duplicateUploadResults[0],
        bunResult: duplicateUploadResults[1],
      });
      expect(duplicateUploadResults[0].status).toBe(201);
      expect(duplicateUploadResults[1].status).toBe(201);
      expect(duplicateUploadResults[0].body.uploaded[0].duplicate).toBe(true);
      expect(duplicateUploadResults[1].body.uploaded[0].duplicate).toBe(true);

      const scanProbe = {
        path: '/api/media/duplicates/scan',
        method: 'POST',
        token: true,
        json: {},
      };
      const [expressScan, bunScan] = await Promise.all([
        capture(express.baseUrl, scanProbe),
        capture(bun.baseUrl, scanProbe),
      ]);
      results.push({
        probe: 'POST /api/media/duplicates/scan',
        expressResult: expressScan,
        bunResult: bunScan,
      });
      expect(expressScan.status).toBe(202);
      expect(bunScan.status).toBe(202);
      await Promise.all([waitForDuplicateScan(express), waitForDuplicateScan(bun)]);
      const [expressReport, bunReport] = await Promise.all([
        capture(express.baseUrl, { path: '/api/media/duplicates/status', token: true }),
        capture(bun.baseUrl, { path: '/api/media/duplicates/status', token: true }),
      ]);
      results.push({
        probe: 'GET /api/media/duplicates/status (completed scan)',
        expressResult: expressReport,
        bunResult: bunReport,
      });

      const differences = results.filter(
        ({ expressResult, bunResult }) => !isDeepStrictEqual(expressResult, bunResult),
      );
      if (differences.length) {
        throw new Error(
          differences
            .map(({ probe, expressResult, bunResult }) => {
              const summary = (result) => ({
                status: result.status,
                contentType: result.contentType,
                location: result.location,
                cacheControl: result['cache-control'],
                body: typeof result.body === 'string' ? result.body.slice(0, 180) : result.body,
              });
              return `${probe}\nExpress: ${JSON.stringify(summary(expressResult))}\nBun: ${JSON.stringify(summary(bunResult))}`;
            })
            .join('\n'),
        );
      }
    } finally {
      express.child.kill('SIGTERM');
      bun.child.kill('SIGTERM');
      await new Promise((resolve) => tikwmStub.server.close(resolve));
      fs.rmSync(expressFixture.root, { recursive: true, force: true });
      fs.rmSync(bunFixture.root, { recursive: true, force: true });
    }
  }, 60000);
});
