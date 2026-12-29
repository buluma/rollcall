/* global Request */
import { describe, expect, test } from 'bun:test';
import { createBunRouter } from '../lib/bunRouter.js';

const get = (router, path) => router.dispatch(new Request(`http://rollcall.test${path}`));

describe('Bun router', () => {
  // The Vault trash page failed on the real server only: it checks the lock in
  // a handler of its own, and the router ran just the first one (RC-169).
  test('runs the handlers of a route in order, each calling the next', async () => {
    const router = createBunRouter();
    const ran = [];
    router.get(
      '/files/:id',
      (req, res, next) => {
        ran.push('check');
        req.checked = true;
        next();
      },
      async (req, res) => {
        ran.push('answer');
        res.json({ id: req.params.id, checked: req.checked });
      },
    );
    const response = await get(router, '/files/a');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'a', checked: true });
    expect(ran).toEqual(['check', 'answer']);
  });

  test('stops at a handler that answers', async () => {
    const router = createBunRouter();
    let ran = false;
    router.post(
      '/files',
      (req, res) => res.status(403).json({ error: 'locked' }),
      () => (ran = true),
    );
    const response = await router.dispatch(
      new Request('http://rollcall.test/files', { method: 'POST' }),
    );
    expect(response.status).toBe(403);
    expect(ran).toBe(false);
  });

  test('answers 500 when a later handler fails or an error is passed on', async () => {
    const router = createBunRouter();
    const pass = (req, res, next) => void next();
    router.get('/throws', pass, () => {
      throw new Error('broken');
    });
    router.get('/rejects', pass, async () => {
      throw new Error('broken');
    });
    router.get(
      '/passed',
      (req, res, next) => next(new Error('broken')),
      (req, res) => res.json({}),
    );
    for (const path of ['/throws', '/rejects', '/passed']) {
      const response = await get(router, path);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'broken' });
    }
  });

  test('answers 404 when the last handler calls next', async () => {
    const router = createBunRouter();
    router.get('/none', (req, res, next) => next());
    expect((await get(router, '/none')).status).toBe(404);
  });
});
