/**
 * A first-in, first-out queue that runs one task at a time, with a time limit
 * per task so a stuck printer or driver cannot hold up the tasks behind it.
 * The print manager keeps one per physical printer, plus one for the brief
 * Windows spooler hand-off (see manager.ts).
 */

export interface QueuedResult<T> {
  value: T;
  /** Time spent waiting for earlier jobs, in milliseconds. */
  waitedMs: number;
  /** Time the job itself took, in milliseconds. */
  ranMs: number;
}

export class PrintTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`The printer did not respond within ${Math.round(timeoutMs / 1000)} seconds`);
    this.name = 'PrintTimeoutError';
  }
}

export interface SerialQueue {
  /**
   * Runs `task` after every earlier task has settled. If it takes longer than
   * `timeoutMs` the returned promise rejects with PrintTimeoutError, `onTimeout`
   * is called so the caller can release resources, and the queue moves on.
   */
  run<T>(
    task: () => Promise<T>,
    options?: { timeoutMs?: number; onTimeout?: () => void },
  ): Promise<QueuedResult<T>>;
  /** Jobs waiting or running. */
  readonly size: number;
}

export function createSerialQueue(defaultTimeoutMs = 45_000): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;

  return {
    get size() {
      return pending;
    },
    run<T>(
      task: () => Promise<T>,
      options: { timeoutMs?: number; onTimeout?: () => void } = {},
    ): Promise<QueuedResult<T>> {
      const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
      const queuedAt = Date.now();
      pending += 1;

      const job = tail.then(async () => {
        const startedAt = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const value = await Promise.race([
            task(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                options.onTimeout?.();
                reject(new PrintTimeoutError(timeoutMs));
              }, timeoutMs);
            }),
          ]);
          return { value, waitedMs: startedAt - queuedAt, ranMs: Date.now() - startedAt };
        } finally {
          if (timer) clearTimeout(timer);
          pending -= 1;
        }
      });
      // The next job waits for this one to settle, whether it worked or not.
      tail = job.catch(() => undefined);
      return job;
    },
  };
}
