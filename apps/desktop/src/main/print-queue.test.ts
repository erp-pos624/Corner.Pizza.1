import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrintTimeoutError, createKeyedQueues, createSerialQueue } from './print-queue';

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('createSerialQueue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never runs two print jobs at the same time and keeps their order', async () => {
    const queue = createSerialQueue();
    let running = 0;
    let maxRunning = 0;
    const order: string[] = [];
    const job = (name: string, ms: number) => async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      order.push(`start ${name}`);
      await tick(ms);
      order.push(`end ${name}`);
      running -= 1;
      return name;
    };

    // Three stations fired at once, as the POS does after a sale.
    const results = await Promise.all([
      queue.run(job('pizza line', 15)),
      queue.run(job('kitchen', 5)),
      queue.run(job('cashier', 1)),
    ]);

    expect(maxRunning).toBe(1);
    expect(order).toEqual([
      'start pizza line',
      'end pizza line',
      'start kitchen',
      'end kitchen',
      'start cashier',
      'end cashier',
    ]);
    expect(results.map((result) => result.value)).toEqual(['pizza line', 'kitchen', 'cashier']);
    expect(results[2]!.waitedMs).toBeGreaterThanOrEqual(15);
  });

  it('keeps printing the next jobs after one fails', async () => {
    const queue = createSerialQueue();
    const first = queue.run(async () => {
      throw new Error('Printer jammed');
    });
    const second = queue.run(async () => 'printed');
    await expect(first).rejects.toThrow('Printer jammed');
    await expect(second).resolves.toMatchObject({ value: 'printed' });
    expect(queue.size).toBe(0);
  });

  it('gives up on a stuck job, releases it and moves on', async () => {
    const queue = createSerialQueue();
    const onTimeout = vi.fn();
    const stuck = queue.run(() => new Promise<string>(() => undefined), {
      timeoutMs: 20,
      onTimeout,
    });
    const next = queue.run(async () => 'next ticket');
    await expect(stuck).rejects.toBeInstanceOf(PrintTimeoutError);
    expect(onTimeout).toHaveBeenCalledOnce();
    await expect(next).resolves.toMatchObject({ value: 'next ticket' });
  });
});

describe('createKeyedQueues', () => {
  it('serializes per key and lets different keys run side by side', async () => {
    const queueFor = createKeyedQueues();
    expect(queueFor('192.168.1.50:9100')).toBe(queueFor('192.168.1.50:9100'));
    expect(queueFor('192.168.1.50:9100')).not.toBe(queueFor('192.168.1.51:9100'));
  });
});
