import { expect, it } from 'vitest';
import { KeyedQueue } from '../src/core/keyed-queue.js';

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

it('runs tasks of one key in order and different keys in parallel', async () => {
  const q = new KeyedQueue();
  const log: string[] = [];
  const task = (name: string, ms: number) => async () => {
    log.push(`start ${name}`);
    await tick(ms);
    log.push(`end ${name}`);
    return name;
  };
  const results = await Promise.all([
    q.run('a', task('a1', 10)),
    q.run('a', task('a2', 1)),
    q.run('b', task('b1', 1)),
  ]);
  expect(results).toEqual(['a1', 'a2', 'b1']);
  expect(log.indexOf('end a1')).toBeLessThan(log.indexOf('start a2'));
  expect(log.indexOf('start b1')).toBeLessThan(log.indexOf('end a1'));
});

it('does not let a failing task block the next one, and forgets idle keys', async () => {
  const q = new KeyedQueue();
  const failed = q.run('a', async () => {
    throw new Error('boom');
  });
  const next = q.run('a', async () => 'ok');
  await expect(failed).rejects.toThrow('boom');
  await expect(next).resolves.toBe('ok');
  await tick(0);
  expect(q.size).toBe(0);
});
