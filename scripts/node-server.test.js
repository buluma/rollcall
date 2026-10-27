'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const PASSWORD_HASH =
  'scrypt$131072$8$1$AQEBAQEBAQEBAQEBAQEBAQ$6bHynk0Kfuo1B8ocxCLEgrE144x6-SiXACNcjijD3dk';

test(
  'Node/Express preserves public counts, authentication, cookies, CSRF and vault contracts',
  { timeout: 30000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-node-http-'));
    const media = path.join(root, 'media');
    fs.mkdirSync(media);
    fs.writeFileSync(
      path.join(root, 'rollcall-index.json'),
      JSON.stringify({
        version: 2,
        model: 'buffalo_l',
        dim: 512,
        faces: [],
        persons: [{ id: 'p1', name: 'Person 1', nameSource: 'default', mediaUrls: [] }],
      }),
    );
    const listener = net.createServer();
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    const child = spawn(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        ROLLCALL_DATA_DIR: root,
        ROLLCALL_MEDIA_DIR: media,
        INDEXER_AUTH_TOKEN: 'node-contract-token',
        ROLLCALL_AUTH_PASSWORD_HASH: PASSWORD_HASH,
        ROLLCALL_VAULT_PASSWORD_HASH: PASSWORD_HASH,
        ROLLCALL_SESSION_SECRET: 'node-contract-session-secret',
        ROLLCALL_SIDECAR_URL: 'http://127.0.0.1:9',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', (chunk) => {
      logs += chunk;
    });
    child.stderr.on('data', (chunk) => {
      logs += chunk;
    });
    const base = `http://127.0.0.1:${port}`;
    const request = (url, options) => fetch(base + url, options);
    try {
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        if (child.exitCode !== null) throw new Error(logs);
        try {
          ready = (await request('/api/auth/status')).ok;
        } catch {
          /* starting */
        }
        if (ready) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(ready, true, logs);
      assert.equal((await request('/api/media/persons')).status, 401);
      const counts = await request('/api/sidebar-counts');
      assert.equal(counts.status, 200);
      assert.deepEqual(await counts.json(), { unknown: 1, review: 1, inbox: 0 });
      assert.equal((await request('/api/sidebar-counts', { method: 'HEAD' })).status, 200);
      const tokenHeaders = { 'X-Indexer-Token': 'node-contract-token' };
      assert.equal((await request('/api/media/persons', { headers: tokenHeaders })).status, 200);
      const login = await request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'fixture-password' }),
      });
      assert.equal(login.status, 200);
      const cookies = login.headers.getSetCookie();
      assert.equal(cookies.length, 2);
      assert(cookies.some((value) => value.includes('HttpOnly')));
      const cookie = cookies.map((value) => value.split(';')[0]).join('; ');
      const csrf = cookies
        .find((value) => value.startsWith('rollcall_csrf='))
        .split(';')[0]
        .slice('rollcall_csrf='.length);
      assert.equal(
        (await request('/api/media/persons', { headers: { Cookie: cookie } })).status,
        200,
      );
      assert.equal(
        (await request('/api/auth/logout', { method: 'POST', headers: { Cookie: cookie } })).status,
        403,
      );
      const filename = 'café photo.jpg';
      const mediaUrl = `/media-files/${encodeURIComponent(filename)}`;
      fs.writeFileSync(path.join(media, filename), 'private bytes');
      const jsonHeaders = { ...tokenHeaders, 'Content-Type': 'application/json' };
      const adopt = await request('/api/media/vault/adopt', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ urls: [mediaUrl] }),
      });
      assert.equal(adopt.status, 201);
      const itemId = (await adopt.json()).adopted[0].id;
      const deleteBatch = (headers) =>
        request('/api/media/batch', {
          method: 'DELETE',
          headers,
          body: JSON.stringify({ urls: [mediaUrl, mediaUrl] }),
        });
      assert.equal((await deleteBatch(jsonHeaders)).status, 403);
      assert.equal(fs.existsSync(path.join(media, filename)), true);
      const unlock = await request('/api/vault/unlock', {
        method: 'POST',
        headers: { ...tokenHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'fixture-password' }),
      });
      assert.equal(unlock.status, 200);
      const vaultCookie = unlock.headers.getSetCookie()[0].split(';')[0];
      const vaultStatus = await request('/api/vault/status', {
        headers: { ...tokenHeaders, Cookie: vaultCookie },
      });
      assert.deepEqual(await vaultStatus.json(), { configured: true, unlocked: true });
      assert.equal((await deleteBatch({ ...jsonHeaders, Cookie: vaultCookie })).status, 200);
      assert.equal(fs.existsSync(path.join(media, filename)), false);
      const restored = await request(`/api/media/vault/items/${itemId}/restore`, {
        method: 'POST',
        headers: { ...tokenHeaders, Cookie: vaultCookie },
      });
      assert.equal(restored.status, 200);
      assert.equal(fs.readFileSync(path.join(media, filename), 'utf8'), 'private bytes');
      const logout = await request('/api/auth/logout', {
        method: 'POST',
        headers: { Cookie: cookie, 'X-Rollcall-CSRF': csrf },
      });
      assert.equal(logout.status, 200);
      assert(logout.headers.getSetCookie().every((value) => value.includes('Max-Age=0')));
      for (let i = 0; i < 5; i++)
        assert.equal(
          (
            await request('/api/auth/login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{}',
            })
          ).status,
          401,
        );
      assert.equal(
        (
          await request('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          })
        ).status,
        429,
      );
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await exited;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
