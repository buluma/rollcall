'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

// This fixed-salt fixture was encoded with Node's scryptSync. It contains no
// credential used outside this test and checks Bun can verify old hashes.
const PASSWORD_HASH =
  'scrypt$131072$8$1$AQEBAQEBAQEBAQEBAQEBAQ$6bHynk0Kfuo1B8ocxCLEgrE144x6-SiXACNcjijD3dk';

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

async function waitFor(base, child, output) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (child.exitCode !== null) throw new Error(`Bun exited: ${output.join('')}`);
    try {
      const response = await fetch(`${base}/api/auth/status`);
      if (response.ok) return;
    } catch {
      /* listener is starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Bun did not start: ${output.join('')}`);
}

describe('Bun standalone HTTP contract', () => {
  test('does not serve durable data files when the data and media roots overlap', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-bun-overlapping-roots-'));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    fs.writeFileSync(path.join(root, 'photo.jpg'), 'public media');
    fs.writeFileSync(path.join(root, 'rollcall.sqlite-backup'), 'sqlite fixture');
    fs.writeFileSync(path.join(root, 'rollcall-index.json'), 'private state');
    fs.mkdirSync(path.join(root, 'reconciliation-backups'));
    fs.writeFileSync(path.join(root, 'reconciliation-backups', 'old.sqlite'), 'backup');
    const child = spawn('bun', ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        ROLLCALL_MEDIA_DIR: root,
        ROLLCALL_DATA_DIR: root,
        ROLLCALL_SIDECAR_URL: 'http://127.0.0.1:9',
        INDEXER_AUTH_TOKEN: 'bun-overlap-token',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk.toString()));
    child.stderr.on('data', (chunk) => output.push(chunk.toString()));
    const headers = { 'X-Indexer-Token': 'bun-overlap-token' };
    try {
      await waitFor(base, child, output);
      expect((await fetch(`${base}/media-files/photo.jpg`, { headers })).status).toBe(200);
      for (const file of [
        'rollcall.sqlite',
        'rollcall.sqlite-backup',
        'rollcall-index.json',
        'reconciliation-backups/old.sqlite',
      ]) {
        expect((await fetch(`${base}/media-files/${file}`, { headers })).status).toBe(404);
      }
    } finally {
      child.kill('SIGTERM');
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  test('serves the UI and keeps auth, JSON bounds, and uploads intact', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-bun-server-'));
    const media = path.join(root, 'media');
    const data = path.join(root, 'data');
    fs.mkdirSync(media);
    fs.mkdirSync(data);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn('bun', ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        ROLLCALL_MEDIA_DIR: media,
        ROLLCALL_DATA_DIR: data,
        ROLLCALL_SIDECAR_URL: 'http://127.0.0.1:9',
        INDEXER_AUTH_TOKEN: 'bun-contract-token',
        ROLLCALL_AUTH_PASSWORD_HASH: PASSWORD_HASH,
        ROLLCALL_SESSION_SECRET: 'bun-contract-session-secret',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk.toString()));
    child.stderr.on('data', (chunk) => output.push(chunk.toString()));
    try {
      await waitFor(base, child, output);
      expect((await fetch(base)).status).toBe(200);
      expect((await fetch(`${base}/health`, { method: 'HEAD' })).status).toBe(503);
      expect((await fetch(`${base}/api/media/persons`)).status).toBe(401);
      expect((await fetch(`${base}/API/MEDIA/PERSONS`)).status).toBe(401);
      const headers = { 'X-Indexer-Token': 'bun-contract-token' };
      expect((await fetch(`${base}/api/media/persons`, { headers })).status).toBe(200);
      expect(await (await fetch(`${base}/api/auth/status`)).json()).toEqual({
        configured: true,
        authenticated: false,
        via: null,
      });
      const login = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'fixture-password' }),
      });
      expect(login.status).toBe(200);
      const cookies = login.headers.get('set-cookie');
      const session = cookies.match(/rollcall_session=([^;]+)/)?.[1];
      const csrf = cookies.match(/rollcall_csrf=([^;]+)/)?.[1];
      expect(session).toBeTruthy();
      expect(csrf).toBeTruthy();
      const cookieHeader = `rollcall_session=${session}; rollcall_csrf=${csrf}`;
      expect(
        (await fetch(`${base}/api/media/persons`, { headers: { Cookie: cookieHeader } })).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${base}/api/auth/logout`, {
            method: 'POST',
            headers: { Cookie: cookieHeader },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${base}/api/auth/logout`, {
            method: 'POST',
            headers: { Cookie: cookieHeader, 'X-Rollcall-CSRF': csrf },
          })
        ).status,
      ).toBe(200);

      const invalid = await fetch(`${base}/tiktok/resolve`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: '{',
      });
      expect(invalid.status).toBe(400);
      const oversized = await fetch(`${base}/tiktok/resolve`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'x'.repeat(1024 * 1024) }),
      });
      expect(oversized.status).toBe(413);

      const form = new FormData();
      form.append(
        'files',
        new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], {
          type: 'image/svg+xml',
        }),
        'sample.jpg',
      );
      const uploaded = await fetch(`${base}/api/media/upload`, {
        method: 'POST',
        headers,
        body: form,
      });
      expect(uploaded.status).toBe(201);
      expect((await uploaded.json()).uploaded).toHaveLength(1);

      const tooMany = new FormData();
      for (let index = 0; index < 51; index++) {
        tooMany.append('files', new Blob(['x']), `file-${index}.jpg`);
      }
      const rejected = await fetch(`${base}/api/media/upload`, {
        method: 'POST',
        headers,
        body: tooMany,
      });
      expect(rejected.status).toBe(400);
      expect(fs.readdirSync(media)).toHaveLength(1);
    } finally {
      child.kill('SIGTERM');
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30000);

  // Bun.serve's default 10s idleTimeout closed bodyless requests whose handler
  // stayed silent that long (the daily /tiktok/download-favorites cron got an
  // empty reply while the run itself finished). A stub TikTok origin that
  // answers after 12s keeps a real route busy past that default.
  test('keeps a slow bodyless request open past the default idle timeout', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-bun-idle-'));
    const slowOrigin = http.createServer((req, res) => {
      setTimeout(() => {
        res.statusCode = 404;
        res.end();
      }, 12000);
    });
    await new Promise((resolve) => slowOrigin.listen(0, '127.0.0.1', resolve));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn('bun', ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        ROLLCALL_DATA_DIR: root,
        ROLLCALL_SIDECAR_URL: 'http://127.0.0.1:9',
        INDEXER_AUTH_TOKEN: 'bun-idle-token',
        TIKTOK_WEB_BASE_URL: `http://127.0.0.1:${slowOrigin.address().port}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk.toString()));
    child.stderr.on('data', (chunk) => output.push(chunk.toString()));
    try {
      await waitFor(base, child, output);
      const response = await fetch(`${base}/tiktok/profile-summary/someone`, {
        headers: { 'X-Indexer-Token': 'bun-idle-token' },
      });
      expect(response.status).toBe(404);
      expect((await response.json()).error).toBe('user_not_found');
    } finally {
      child.kill('SIGTERM');
      slowOrigin.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
