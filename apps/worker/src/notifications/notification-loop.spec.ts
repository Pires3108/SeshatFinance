import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationLoop } from './notification-loop.js';

const options = { intervalMs: 1_000, stopLimitMs: 500 };

describe('NotificationLoop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips an interval while a run is in progress, then goes on', async () => {
    const finish: (() => void)[] = [];
    const loop = new NotificationLoop(
      () => new Promise<void>((resolve) => finish.push(resolve)),
      options,
    );
    loop.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finish).toHaveLength(1);
    finish[0]?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(finish).toHaveLength(2);
    finish[1]?.();
    await expect(loop.stop()).resolves.toBe(true);
  });

  it('asks the run to stop, waits for it and starts no other', async () => {
    let runs = 0;
    const loop = new NotificationLoop(async (shouldStop) => {
      runs += 1;
      while (!shouldStop())
        await new Promise((resolve) => setTimeout(resolve, 10));
    }, options);
    loop.start();
    const stopped = loop.stop();
    await vi.advanceTimersByTimeAsync(10);
    await expect(stopped).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toBe(1);
  });

  it('gives up at the limit when the run does not end', async () => {
    const loop = new NotificationLoop(
      () => new Promise<void>(() => undefined),
      options,
    );
    loop.start();
    let result: boolean | undefined;
    void loop.stop().then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(499);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe(false);
  });
});
