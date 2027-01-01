/* global EventTarget, Event, Request */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { rememberPosition } from '../web/src/lib/watch-position.js';

const require = createRequire(import.meta.url);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcall-watch-'));
const media = path.join(data, 'media');
process.env.ROLLCALL_DATA_DIR = data;
process.env.ROLLCALL_MEDIA_DIR = media;
fs.mkdirSync(media);
const auth = require('../lib/auth');
const store = require('../lib/sqliteStore');
const indexer = require('../lib/faceIndexer');
const vaultStore = require('../lib/vaultStore');
const { createBunRouter } = require('../lib/bunRouter');
const { createFaceRoutes } = require('../lib/faceRoutes');
const { MEDIA_EXTS, scanMediaDir } = require('../lib/mediaScanner');

afterAll(() => {
  store.close();
  fs.rmSync(data, { recursive: true, force: true });
});

describe('the server', () => {
  const SECRET = 'watch-secret';
  const unlocked = { cookie: `rollcall_vault_session=${auth.signSession(SECRET)}` };
  const url = (name) => `/media-files/${encodeURIComponent(name)}`;
  const router = createFaceRoutes({
    ...indexer,
    routerFactory: createBunRouter,
    mediaDataDir: media,
    scanMediaDir,
    mediaExts: MEDIA_EXTS,
    facesBuildIndex: indexer.buildIndex,
    facesStatus: indexer.getStatus,
    watchPositions: store.watchPositions,
    vaultConfigured: true,
    vaultSessionSecret: SECRET,
  });
  const call = async (method, target, { body, headers } = {}) => {
    const answer = await router.dispatch(
      new Request(`http://localhost${target}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(body && { body: JSON.stringify(body) }),
      }),
    );
    return { status: answer.status, body: await answer.json() };
  };
  const ask = (name, headers) =>
    call('GET', `/watch-position?url=${encodeURIComponent(url(name))}`, { headers });
  const put = (name, position, duration = 600, headers) =>
    call('PUT', '/watch-position', { body: { url: url(name), position, duration }, headers });

  beforeEach(() => {
    store.remove('vault');
    for (const name of ['long é.mp4', 'secret.mp4', 'photo.jpg'])
      fs.writeFileSync(path.join(media, name), name);
    store.watchPositions.remove(['long é.mp4', 'secret.mp4']);
  });

  test('remembers where a video was left, without touching what is kept in memory', async () => {
    expect((await ask('long é.mp4')).body).toEqual({ position: null });
    const token = store.changeToken();
    expect(await put('long é.mp4', 192.5)).toEqual({
      status: 200,
      body: { ok: true, finished: false },
    });
    expect((await ask('long é.mp4')).body).toEqual({ position: 192.5 });
    expect(store.changeToken()).toBe(token);
  });

  test.each([
    ['hardly begun', 9, 600, null],
    ['begun', 10, 600, 10],
    ['almost at the end', 569, 600, 569],
    ['in the last seconds', 571, 600, null],
    ['past the end', 700, 600, null],
    ['in the last seconds of a shorter one', 74, 78, null],
    ['before those', 72, 78, 72],
  ])('one that is %s', async (_, position, duration, expected) => {
    await put('long é.mp4', 300);
    await put('long é.mp4', position, duration);
    expect((await ask('long é.mp4')).body).toEqual({ position: expected });
  });

  test.each([
    [6, 5.3, false],
    [6, 5.4, true],
    [40, 35.9, false],
    [40, 36, true],
    [60, 54, false],
    [60, 55, true],
  ])('one of %d s counts as watched near its end only (RC-199)', async (duration, position, is) => {
    expect((await put('long é.mp4', position, duration)).body.finished).toBe(is);
    expect(store.watchPositions.watched().has('long é.mp4')).toBe(is);
  });

  test('one that was watched stays watched when it is started again', async () => {
    const watched = () => [...store.watchPositions.watched()];
    await put('long é.mp4', 590);
    expect(watched()).toEqual(['long é.mp4']);
    await put('long é.mp4', 2);
    expect(watched()).toEqual(['long é.mp4']);
    expect((await ask('long é.mp4')).body).toEqual({ position: null });
    await put('long é.mp4', 200);
    expect(watched()).toEqual(['long é.mp4']);
    expect((await ask('long é.mp4')).body).toEqual({ position: 200 });
    store.watchPositions.remove(['long é.mp4']);
    expect(watched()).toEqual([]);
  });

  test('refuses what is not a video of the library, and times that are none', async () => {
    expect((await ask('photo.jpg')).status).toBe(400);
    expect((await call('GET', '/watch-position')).status).toBe(400);
    expect((await ask('../outside.mp4')).status).toBe(400);
    expect((await put('gone.mp4', 20)).status).toBe(404);
    for (const [position, duration] of [
      ['20', 600],
      [-1, 600],
      [20, 0],
      [20, null],
    ])
      expect((await put('long é.mp4', position, duration)).status).toBe(400);
    expect((await call('PUT', '/watch-position')).status).toBe(400);
  });

  test('a locked Vault neither tells nor changes anything about its videos', async () => {
    vaultStore.createItem({
      storageName: 'secret.mp4',
      originalName: 'secret.mp4',
      type: 'video',
      size: 1,
      sha256: 'x',
    });
    expect((await put('secret.mp4', 200, 600, unlocked)).status).toBe(200);
    expect((await ask('secret.mp4')).status).toBe(403);
    expect((await put('secret.mp4', 300)).status).toBe(403);
    expect((await ask('secret.mp4', unlocked)).body).toEqual({ position: 200 });
  });

  test('deleting a video forgets it', async () => {
    await put('long é.mp4', 200);
    const gone = await call('DELETE', '/batch', { body: { urls: [url('long é.mp4')] } });
    expect(gone.body.deleted).toBe(1);
    expect(store.watchPositions.get('long é.mp4')).toBeNull();
  });
});

describe('the viewer', () => {
  class Video extends EventTarget {
    constructor(duration) {
      super();
      Object.assign(this, { duration, readyState: 0, time: 0 });
    }
    get currentTime() {
      return this.time;
    }
    set currentTime(time) {
      this.time = time;
      this.tell('seeking');
    }
    tell(...types) {
      for (const type of types) this.dispatchEvent(new Event(type));
    }
    playTo(time) {
      this.time = time;
      this.tell('timeupdate');
    }
  }
  const settle = () => sleep(0);
  async function open({ duration = 600, left = null, load = async () => left } = {}) {
    const video = new Video(duration);
    const deps = { load: mock(load), save: mock(), onResume: mock() };
    const memory = rememberPosition(video, deps);
    video.readyState = 1;
    video.tell('loadedmetadata');
    await settle();
    return { video, memory, ...deps, saves: () => deps.save.mock.calls.map(([at]) => at) };
  }

  test('goes on where the video was left and says so', async () => {
    const { video, onResume, saves } = await open({ left: 192 });
    expect(video.currentTime).toBe(192);
    expect(onResume).toHaveBeenCalledWith(192);
    video.tell('timeupdate', 'pause');
    expect(saves()).toEqual([]);
  });

  test('saves now and then, when it pauses, and when it is left', async () => {
    const { video, memory, saves, save } = await open();
    for (const time of [3, 9, 11, 15, 20.5]) video.playTo(time);
    expect(saves()).toEqual([11]);
    video.tell('pause');
    video.playTo(25);
    memory.destroy();
    expect(saves()).toEqual([11, 20.5, 25]);
    expect(save).toHaveBeenLastCalledWith(25, 600);
    video.playTo(90);
    memory.keep();
    expect(saves()).toHaveLength(3);
  });

  test('a look at the first seconds does not replace anything, but starting over does', async () => {
    const short = await open({ load: () => Promise.reject(new Error('offline')) });
    short.video.playTo(4);
    short.memory.destroy();
    expect(short.saves()).toEqual([]);

    const again = await open({ left: 192 });
    again.video.currentTime = 0;
    again.video.playTo(2);
    again.memory.destroy();
    expect(again.saves().at(-1)).toBe(2);
  });

  test('leaves streams alone, and short clips that are not played to near their end', async () => {
    for (const duration of [59, Infinity, NaN]) {
      const { video, memory, load, saves } = await open({ duration, left: 30 });
      video.playTo(40);
      video.tell('pause');
      memory.destroy();
      expect(load).not.toHaveBeenCalled();
      expect(saves()).toEqual([]);
    }
  });

  test('says once that a short clip was watched, however often it loops (RC-199)', async () => {
    const { video, memory, load, save } = await open({ duration: 6, left: 3 });
    for (const time of [1, 5.3]) video.playTo(time);
    expect(save).not.toHaveBeenCalled();
    for (const time of [5.5, 5.8, 0.1, 5.6]) video.playTo(time);
    video.tell('pause', 'ended');
    memory.destroy();
    expect(save.mock.calls).toEqual([[5.5, 6]]);
    expect([load.mock.calls.length, video.currentTime]).toEqual([0, 5.6]);
  });

  test('a clip too short for a look at the time before its end counts when it ends', async () => {
    const { video, save } = await open({ duration: 1 });
    video.time = 1;
    video.tell('ended');
    expect(save.mock.calls).toEqual([[1, 1]]);
  });

  test('the server takes every short clip that is reported for watched', async () => {
    for (let duration = 0.5; duration < 60; duration += 0.7) {
      const { video, save } = await open({ duration });
      for (let time = 0; time <= duration; time += duration / 300) video.playTo(time);
      expect(save).toHaveBeenCalledTimes(1);
      const [position] = save.mock.calls[0];
      expect(store.watchPositions.set('long é.mp4', position, duration)).toBe(true);
    }
  });

  test('does not take anyone away from where they went, nor act once it is left', async () => {
    let answer;
    const load = () => new Promise((resolve) => (answer = resolve));
    const moved = await open({ load });
    moved.video.currentTime = 400;
    answer(192);
    await settle();
    expect(moved.video.currentTime).toBe(400);
    expect(moved.onResume).not.toHaveBeenCalled();
    moved.video.tell('pause');
    expect(moved.saves()).toEqual([400]);

    const left = await open({ load });
    left.video.playTo(20);
    left.memory.destroy();
    answer(192);
    await settle();
    expect(left.video.currentTime).toBe(20);
    expect(left.saves()).toEqual([]);
  });
});
