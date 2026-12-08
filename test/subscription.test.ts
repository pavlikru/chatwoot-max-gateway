import { afterEach, expect, it, vi } from 'vitest';
import { ensureSubscription, startSubscriptionWatchdog } from '../src/max/subscription.js';
import { SUBSCRIBED_UPDATE_TYPES } from '../src/max/types.js';
import { silentLogger } from './helpers/fake-chatwoot.js';

const url = 'https://gw.example.invalid/max/webhook';

function fakeMax(initial: string[] = []) {
  let urls = [...initial];
  return {
    getSubscriptions: vi.fn(async () => urls.map((u) => ({ url: u }))),
    subscribe: vi.fn(async (p: { url: string }) => {
      urls.push(p.url);
    }),
    drop: () => {
      urls = [];
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it('creates the subscription with the D4 update types and the secret when missing', async () => {
  const max = fakeMax(['https://other.example.invalid/hook']);
  await ensureSubscription({ max, url, secret: 's3cret', logger: silentLogger });
  expect(max.subscribe).toHaveBeenCalledWith({
    url,
    updateTypes: SUBSCRIBED_UPDATE_TYPES,
    secret: 's3cret',
  });
});

it('does nothing when it already exists', async () => {
  const max = fakeMax([url]);
  await ensureSubscription({ max, url, secret: 's3cret', logger: silentLogger });
  expect(max.subscribe).not.toHaveBeenCalled();
});

it('watchdog re-checks every 10 minutes, survives failures and stops', async () => {
  vi.useFakeTimers();
  const max = fakeMax();
  max.getSubscriptions.mockRejectedValueOnce(new Error('down'));
  const w = startSubscriptionWatchdog({ max, url, secret: 's3cret', logger: silentLogger });
  await vi.advanceTimersByTimeAsync(0);
  expect(max.subscribe).not.toHaveBeenCalled(); // first tick failed, no crash

  await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
  expect(max.subscribe).toHaveBeenCalledTimes(1);

  max.drop(); // MAX silently removed it
  await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
  expect(max.subscribe).toHaveBeenCalledTimes(2);

  w.stop();
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  expect(max.getSubscriptions).toHaveBeenCalledTimes(3);
});
