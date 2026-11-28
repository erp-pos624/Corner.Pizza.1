/**
 * Offline order queue for the desktop till.
 *
 * When the server cannot be reached, the register hands cash orders to this
 * queue instead of failing. Each order is written to disk (atomically) before
 * the cashier sees "saved", then sent to `POST /orders` one at a time, in the
 * order it was rung up, once the connection is back. Every entry carries the
 * idempotency key it was created with, so a retry after a dropped response
 * returns the same server order instead of creating a second one.
 *
 * Nothing is ever deleted except orders the server has confirmed, and those
 * only after a week. An order the server refuses is kept as NEEDS_REVIEW.
 *
 * The queue also keeps a block of short order numbers leased from the server,
 * so offline receipts carry numbers no other till or online order will use.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ApiRequestPayload,
  ApiResponse,
  OrderNumberLeaseDto,
  OutboxEnqueueInput,
  OutboxEntrySummary,
  OutboxStatus,
} from '@posshope/shared';

export type OutboxState = OutboxEntrySummary['state'];

export interface OutboxEntry {
  id: string;
  idempotencyKey: string;
  shortNumber: number;
  body: unknown;
  total: string;
  cashierName: string | null;
  createdAt: string;
  state: OutboxState;
  attempts: number;
  lastError: string | null;
  serverOrderId: string | null;
  serverOrderNumber: string | null;
  conflicts: boolean;
  syncedAt: string | null;
}

interface OutboxFile {
  version: 1;
  entries: OutboxEntry[];
  /** Unused short numbers leased to this till, lowest first. */
  numbers: number[];
  lastSyncAt: string | null;
}

export interface OutboxDeps {
  /** Authenticated API call; throws when the server cannot be reached. */
  request: <T>(payload: ApiRequestPayload) => Promise<ApiResponse<T>>;
  isSignedIn: () => boolean;
  onStatus?: (status: OutboxStatus) => void;
  now?: () => number;
}

const LEASE_SIZE = 30;
const REFILL_BELOW = 15;
const KEEP_SYNCED_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BACKOFF_MS = 60_000;

/** Server answers that mean "try again later" rather than "this order is wrong". */
function isTransient(status: number): boolean {
  return status === 0 || status === 401 || status === 408 || status === 429 || status >= 500;
}

export class Outbox {
  private data: OutboxFile;
  private readonly file: string;
  private syncing = false;
  private offline = false;
  private backoffMs = 0;
  private nextAttemptAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refilling: Promise<void> | null = null;

  constructor(
    directory: string,
    private readonly deps: OutboxDeps,
  ) {
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
    this.file = join(directory, 'outbox.json');
    this.data = this.load();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private load(): OutboxFile {
    const empty: OutboxFile = { version: 1, entries: [], numbers: [], lastSyncAt: null };
    try {
      if (!existsSync(this.file)) return empty;
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<OutboxFile>;
      return {
        version: 1,
        entries: Array.isArray(parsed.entries) ? parsed.entries : [],
        numbers: Array.isArray(parsed.numbers) ? parsed.numbers.filter(Number.isInteger) : [],
        lastSyncAt: typeof parsed.lastSyncAt === 'string' ? parsed.lastSyncAt : null,
      };
    } catch {
      // Never overwrite a file we could not read: keep it for a manager.
      try {
        renameSync(this.file, `${this.file}.unreadable-${this.now()}`);
      } catch {
        // ignore
      }
      return empty;
    }
  }

  /** Write-then-rename, so a crash mid-write never leaves a half file. */
  private persist(): void {
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data), 'utf8');
    renameSync(temp, this.file);
  }

  status(): OutboxStatus {
    const entries = this.data.entries;
    return {
      pending: entries.filter((entry) => entry.state === 'PENDING').length,
      needsReview: entries.filter((entry) => entry.state === 'NEEDS_REVIEW').length,
      flagged: entries.filter((entry) => entry.state === 'SYNCED' && entry.conflicts).length,
      numbersLeft: this.data.numbers.length,
      syncing: this.syncing,
      lastSyncAt: this.data.lastSyncAt,
      offline: this.offline,
    };
  }

  private emit(): void {
    this.deps.onStatus?.(this.status());
  }

  list(): OutboxEntrySummary[] {
    return [...this.data.entries]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((entry) => ({
        id: entry.id,
        shortNumber: entry.shortNumber,
        createdAt: entry.createdAt,
        total: entry.total,
        cashierName: entry.cashierName,
        state: entry.state,
        attempts: entry.attempts,
        lastError: entry.lastError,
        serverOrderNumber: entry.serverOrderNumber,
        conflicts: entry.conflicts,
      }));
  }

  /** Next leased number, or null when this till has none left. */
  takeNumber(): number | null {
    const number = this.data.numbers.shift() ?? null;
    if (number !== null) this.persist();
    if (this.data.numbers.length < REFILL_BELOW) void this.refillNumbers();
    this.emit();
    return number;
  }

  enqueue(input: OutboxEnqueueInput): { ok: true } | { ok: false; error: string } {
    if (
      !input ||
      typeof input.idempotencyKey !== 'string' ||
      input.idempotencyKey.length < 8 ||
      !Number.isInteger(input.shortNumber) ||
      typeof input.total !== 'string' ||
      typeof input.body !== 'object' ||
      input.body === null
    ) {
      return { ok: false, error: 'The offline order is incomplete' };
    }
    if (this.data.entries.some((entry) => entry.idempotencyKey === input.idempotencyKey)) {
      return { ok: true }; // already queued (double click)
    }
    this.data.entries.push({
      id: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      shortNumber: input.shortNumber,
      body: input.body,
      total: input.total,
      cashierName: typeof input.cashierName === 'string' ? input.cashierName : null,
      createdAt: new Date(this.now()).toISOString(),
      state: 'PENDING',
      attempts: 0,
      lastError: null,
      serverOrderId: null,
      serverOrderNumber: null,
      conflicts: false,
      syncedAt: null,
    });
    try {
      this.persist();
    } catch (error) {
      this.data.entries.pop();
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Could not save the order',
      };
    }
    this.emit();
    return { ok: true };
  }

  retry(id: string): void {
    const entry = this.data.entries.find((candidate) => candidate.id === id);
    if (entry && entry.state === 'NEEDS_REVIEW') {
      entry.state = 'PENDING';
      entry.lastError = null;
      this.persist();
    }
    this.backoffMs = 0;
    this.nextAttemptAt = 0;
    this.emit();
  }

  /** Lease more numbers while online; quietly does nothing when offline. */
  refillNumbers(): Promise<void> {
    if (this.refilling) return this.refilling;
    if (!this.deps.isSignedIn() || this.data.numbers.length >= REFILL_BELOW)
      return Promise.resolve();
    this.refilling = (async () => {
      try {
        const response = await this.deps.request<OrderNumberLeaseDto>({
          method: 'POST',
          path: '/orders/number-lease',
          body: { count: LEASE_SIZE },
        });
        if (response.ok && response.data.end >= response.data.start) {
          for (let number = response.data.start; number <= response.data.end; number += 1) {
            this.data.numbers.push(number);
          }
          this.persist();
          this.emit();
        }
      } catch {
        // Offline: try again on the next tick.
      } finally {
        this.refilling = null;
      }
    })();
    return this.refilling;
  }

  /**
   * Sends waiting orders one at a time, oldest first. Stops at the first
   * network problem (the rest wait for the next attempt); an order the server
   * refuses is set aside for review and the queue moves on.
   */
  async sync(force = false): Promise<OutboxStatus> {
    if (this.syncing) return this.status();
    if (!force && this.now() < this.nextAttemptAt) return this.status();
    if (!this.deps.isSignedIn()) return this.status();
    this.syncing = true;
    this.emit();
    let reachedServer = false;
    try {
      const queue = this.data.entries
        .filter((entry) => entry.state === 'PENDING')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const entry of queue) {
        let response: ApiResponse<{
          id: string;
          orderNumber: string;
          shortNumber?: number | null;
          needsReview?: boolean;
        }>;
        try {
          response = await this.deps.request({ method: 'POST', path: '/orders', body: entry.body });
        } catch (error) {
          this.offline = true;
          entry.lastError = error instanceof Error ? error.message : 'Server unreachable';
          this.persist();
          this.scheduleBackoff();
          return this.status();
        }
        entry.attempts += 1;
        if (response.ok) {
          reachedServer = true;
          entry.state = 'SYNCED';
          entry.serverOrderId = response.data.id;
          entry.serverOrderNumber = response.data.orderNumber;
          // The till's first attempt may have reached the server before the
          // connection dropped: the replay returns that order, numbered online.
          const renumbered =
            typeof response.data.shortNumber === 'number' &&
            response.data.shortNumber !== entry.shortNumber;
          entry.conflicts = Boolean(response.data.needsReview) || renumbered;
          entry.lastError = renumbered
            ? `Receipt #${entry.shortNumber} is order #${response.data.shortNumber} on the server`
            : null;
          entry.syncedAt = new Date(this.now()).toISOString();
          this.persist();
          this.emit();
          continue;
        }
        entry.lastError = response.error.message;
        if (isTransient(response.status)) {
          if (response.status !== 0) reachedServer = true;
          this.offline = response.status === 0;
          this.persist();
          this.scheduleBackoff();
          return this.status();
        }
        reachedServer = true;
        entry.state = 'NEEDS_REVIEW';
        this.persist();
        this.emit();
      }
      this.offline = false;
      this.backoffMs = 0;
      this.nextAttemptAt = 0;
      return this.status();
    } finally {
      if (reachedServer) {
        this.offline = false;
        this.data.lastSyncAt = new Date(this.now()).toISOString();
      }
      this.prune();
      this.persist();
      this.syncing = false;
      this.emit();
    }
  }

  private scheduleBackoff(): void {
    this.backoffMs = Math.min(this.backoffMs ? this.backoffMs * 2 : 5_000, MAX_BACKOFF_MS);
    this.nextAttemptAt = this.now() + this.backoffMs;
  }

  /** Confirmed orders are kept a week for reference, then dropped. */
  private prune(): void {
    const cutoff = this.now() - KEEP_SYNCED_MS;
    this.data.entries = this.data.entries.filter(
      (entry) => entry.state !== 'SYNCED' || !entry.syncedAt || Date.parse(entry.syncedAt) > cutoff,
    );
  }

  /** Background loop: send waiting orders and keep the number block topped up. */
  start(intervalMs = 15_000): void {
    if (this.timer) return;
    const tick = (): void => {
      void this.refillNumbers();
      if (this.data.entries.some((entry) => entry.state === 'PENDING')) void this.sync();
    };
    this.timer = setInterval(tick, intervalMs);
    tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
