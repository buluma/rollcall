import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';

const { createForegroundWork } = createRequire(import.meta.url)('../lib/foregroundWork');

test('is active until every tracked job has settled, failed ones included', async () => {
  const work = createForegroundWork();
  const finish = [];
  const job = work.track((value) => new Promise((resolve) => finish.push(() => resolve(value))));
  expect(work.isActive()).toBe(false);

  const jobs = [job('a'), job('b')];
  finish[0]();
  expect(await jobs[0]).toBe('a');
  expect(work.isActive()).toBe(true);
  finish[1]();
  expect(await jobs[1]).toBe('b');
  expect(work.isActive()).toBe(false);

  const throws = work.track(() => {
    throw new Error('no');
  });
  await expect(throws()).rejects.toThrow('no');
  expect(work.isActive()).toBe(false);
});
