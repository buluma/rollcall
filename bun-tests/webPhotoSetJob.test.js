/* global Response */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';

// What the sidebar and the card badge show (web/src/lib/photo-set-job.svelte.js).
// Svelte compiles `$state` away in the app; here it only has to hand back its value.
const saved = {
  $state: globalThis.$state,
  fetch: globalThis.fetch,
  document: globalThis.document,
  localStorage: globalThis.localStorage,
};
globalThis.$state = (value) => value;
const { photoSetJob, pollPhotoSetJob, refreshPhotoSetJob, resetPhotoSetJob } =
  await import('../web/src/lib/photo-set-job.svelte.js');

describe('photo-set-job', () => {
  let answers;
  const set = (id) => ({ id, url: '/media-files/a.mp4', state: 'running' });
  const answer = (index, value) => answers[index].resolve(Response.json({ sets: value }));

  beforeEach(() => {
    answers = [];
    photoSetJob.sets = [];
    globalThis.document = { cookie: '' };
    globalThis.localStorage = { getItem: () => null };
    globalThis.fetch = () => {
      const pending = Promise.withResolvers();
      answers.push(pending);
      return pending.promise;
    };
  });
  afterEach(() => {
    globalThis.fetch = saved.fetch;
  });
  afterAll(() => {
    Object.assign(globalThis, saved);
  });

  test('a slow answer still counts while the next poll is on its way', async () => {
    const first = pollPhotoSetJob();
    const second = pollPhotoSetJob();
    answer(0, [set('slow')]);
    await first;
    expect(photoSetJob.sets[0].id).toBe('slow');
    answer(1, []);
    await second;
    expect(photoSetJob.sets).toEqual([]);
  });

  test('an answer that arrives after a newer one is dropped', async () => {
    const first = pollPhotoSetJob();
    const second = pollPhotoSetJob();
    answer(1, [set('newer')]);
    await second;
    answer(0, [set('older')]);
    await first;
    expect(photoSetJob.sets[0].id).toBe('newer');
  });

  test('a failed poll keeps what is shown', async () => {
    photoSetJob.sets = [set('kept')];
    const failed = pollPhotoSetJob();
    answers[0].reject(new Error('offline'));
    await failed;
    expect(photoSetJob.sets[0].id).toBe('kept');
  });

  test('an answer from before a refresh does not bring back a set that is gone', async () => {
    const poll = pollPhotoSetJob();
    const refresh = refreshPhotoSetJob();
    answer(0, [set('discarded')]);
    await poll;
    expect(photoSetJob.sets).toEqual([]);
    answer(1, []);
    await refresh;
    expect(photoSetJob.sets).toEqual([]);
  });

  test('a reset hides the set before the server answers, and also when it fails', async () => {
    photoSetJob.sets = [set('previous-session')];
    const reset = resetPhotoSetJob();
    expect(photoSetJob.sets).toEqual([]);
    answers[0].reject(new Error('offline'));
    await reset;
    expect(photoSetJob.sets).toEqual([]);
  });
});
