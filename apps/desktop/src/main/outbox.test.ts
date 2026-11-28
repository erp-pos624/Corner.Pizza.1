import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ApiRequestPayload, ApiResponse } from '@posshope/shared';
import { Outbox, type OutboxDeps } from './outbox';

function folder(): string {
  return mkdtempSync(join(tmpdir(), 'outbox-'));
}

type Handler = (payload: ApiRequestPayload) => Promise<ApiResponse<unknown>>;

function deps(handler: Handler, extra: Partial<OutboxDeps> = {}): OutboxDeps {
  return {
    request: handler as OutboxDeps['request'],
    isSignedIn: () => true,
    ...extra,
  };
}

const unreachable: Handler = async () => {
  throw new TypeError('fetch failed');
};

function order(key: string, shortNumber = 10001) {
  return {
    idempotencyKey: key,
    shortNumber,
    body: { idempotencyKey: key, offline: { shortNumber } },
    total: '100.00',
    cashierName: 'Layla',
  };
}

describe('Outbox', () => {
  it('keeps orders on disk while offline and survives a restart', async () => {
    const dir = folder();
    const first = new Outbox(dir, deps(unreachable));
    expect(first.enqueue(order('offline-key-1'))).toEqual({ ok: true });
    expect(first.enqueue(order('offline-key-2', 10002))).toEqual({ ok: true });
    await first.sync(true);
    expect(first.status()).toMatchObject({ pending: 2, offline: true });

    const afterRestart = new Outbox(dir, deps(unreachable));
    expect(
      afterRestart
        .list()
        .map((entry) => entry.shortNumber)
        .sort(),
    ).toEqual([10001, 10002]);
    expect(afterRestart.status().pending).toBe(2);
  });

  it('sends orders oldest first, one at a time, with their original idempotency key', async () => {
    let clock = 1_000;
    const sent: string[] = [];
    const outbox = new Outbox(
      folder(),
      deps(
        async (payload) => {
          const body = payload.body as { idempotencyKey: string };
          sent.push(body.idempotencyKey);
          return {
            ok: true,
            status: 201,
            data: { id: `srv-${body.idempotencyKey}`, orderNumber: 'ORD-1' },
          };
        },
        { now: () => clock },
      ),
    );
    outbox.enqueue(order('offline-key-a'));
    clock += 10;
    outbox.enqueue(order('offline-key-b'));
    clock += 10;
    outbox.enqueue(order('offline-key-c'));
    await outbox.sync(true);
    expect(sent).toEqual(['offline-key-a', 'offline-key-b', 'offline-key-c']);
    expect(outbox.status()).toMatchObject({ pending: 0, needsReview: 0 });
  });

  it('stops at the first network failure and resumes later without losing or reordering', async () => {
    let online = false;
    const sent: string[] = [];
    let clock = 0;
    const outbox = new Outbox(
      folder(),
      deps(
        async (payload) => {
          if (!online) throw new TypeError('fetch failed');
          sent.push((payload.body as { idempotencyKey: string }).idempotencyKey);
          return { ok: true, status: 201, data: { id: 'x', orderNumber: 'ORD-1' } };
        },
        { now: () => (clock += 1) },
      ),
    );
    outbox.enqueue(order('offline-key-1'));
    outbox.enqueue(order('offline-key-2'));
    await outbox.sync(true);
    expect(sent).toEqual([]);
    online = true;
    await outbox.sync(true);
    expect(sent).toEqual(['offline-key-1', 'offline-key-2']);
  });

  it('sets aside an order the server refuses and keeps going with the rest', async () => {
    const outbox = new Outbox(
      folder(),
      deps(async (payload) => {
        const key = (payload.body as { idempotencyKey: string }).idempotencyKey;
        return key === 'offline-bad-1'
          ? {
              ok: false,
              status: 400,
              error: { code: 'VALIDATION_ERROR', message: 'Item no longer exists' },
            }
          : { ok: true, status: 201, data: { id: 'x', orderNumber: 'ORD-9', needsReview: true } };
      }),
    );
    outbox.enqueue(order('offline-bad-1'));
    outbox.enqueue(order('offline-good-2'));
    await outbox.sync(true);
    const [good, bad] = [...outbox.list()].sort((a, b) => a.state.localeCompare(b.state)).reverse();
    expect(bad).toMatchObject({ state: 'NEEDS_REVIEW', lastError: 'Item no longer exists' });
    expect(good).toMatchObject({ state: 'SYNCED', serverOrderNumber: 'ORD-9', conflicts: true });
    expect(outbox.status()).toMatchObject({ needsReview: 1, flagged: 1 });
  });

  it('waits on a sign-in or server error instead of discarding', async () => {
    for (const status of [401, 503]) {
      const outbox = new Outbox(
        folder(),
        deps(async () => ({ ok: false, status, error: { code: 'X', message: 'later' } })),
      );
      outbox.enqueue(order('offline-wait-1'));
      await outbox.sync(true);
      expect(outbox.status()).toMatchObject({ pending: 1, needsReview: 0 });
    }
  });

  it('puts a refused order back in the queue on retry', async () => {
    let accept = false;
    const outbox = new Outbox(
      folder(),
      deps(async () =>
        accept
          ? { ok: true, status: 201, data: { id: 'x', orderNumber: 'ORD-2' } }
          : { ok: false, status: 409, error: { code: 'CONFLICT', message: 'no' } },
      ),
    );
    outbox.enqueue(order('offline-retry-1'));
    await outbox.sync(true);
    const id = outbox.list()[0]!.id;
    accept = true;
    outbox.retry(id);
    await outbox.sync(true);
    expect(outbox.list()[0]).toMatchObject({ state: 'SYNCED', serverOrderNumber: 'ORD-2' });
  });

  it('flags an order the server had already received under another number', async () => {
    const outbox = new Outbox(
      folder(),
      deps(async () => ({
        ok: true,
        status: 200,
        data: { id: 'x', orderNumber: 'ORD-5', shortNumber: 10050 },
      })),
    );
    outbox.enqueue(order('offline-replay-1', 20001));
    await outbox.sync(true);
    expect(outbox.list()[0]).toMatchObject({
      state: 'SYNCED',
      conflicts: true,
      lastError: 'Receipt #20001 is order #10050 on the server',
    });
  });

  it('ignores a double submit of the same order', () => {
    const outbox = new Outbox(folder(), deps(unreachable));
    outbox.enqueue(order('offline-twice-1'));
    outbox.enqueue(order('offline-twice-1'));
    expect(outbox.list()).toHaveLength(1);
  });

  it('leases numbers while online and hands them out once each', async () => {
    const request = vi.fn(async () => ({
      ok: true as const,
      status: 201,
      data: { start: 20001, end: 20030 },
    }));
    const dir = folder();
    const outbox = new Outbox(dir, deps(request as unknown as Handler));
    await outbox.refillNumbers();
    expect(outbox.status().numbersLeft).toBe(30);
    const taken = [outbox.takeNumber(), outbox.takeNumber()];
    expect(taken).toEqual([20001, 20002]);
    // A restart never hands out a number twice.
    expect(new Outbox(dir, deps(unreachable)).takeNumber()).toBe(20003);
  });

  it('has no number to give when the till never leased any', () => {
    const outbox = new Outbox(folder(), deps(unreachable));
    expect(outbox.takeNumber()).toBeNull();
  });

  it('keeps an unreadable queue file aside instead of overwriting it', () => {
    const dir = folder();
    writeFileSync(join(dir, 'outbox.json'), '{ broken');
    const outbox = new Outbox(dir, deps(unreachable));
    outbox.enqueue(order('offline-new-1'));
    const files = readdirSync(dir);
    expect(files.some((name) => name.startsWith('outbox.json.unreadable-'))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'outbox.json'), 'utf8')).entries).toHaveLength(1);
  });
});
