/**
 * ParallelPrintManager: the one place station tickets are printed.
 *
 * Every ticket, for a Windows or a network printer, follows one lifecycle:
 *
 *   validate -> queue for its physical printer -> render to a 1-bit bitmap
 *   -> encode as ESC/POS -> send raw -> follow up -> log
 *
 * - One queue per physical printer. Tickets for the same printer print in the
 *   order they arrive; different printers work in parallel, so a slow or
 *   offline printer never holds up the others.
 * - No printer driver renders anything: the bytes are the printer's own
 *   commands (escpos.ts), sent RAW through the Windows spooler
 *   (windows-printer.ts) or over TCP port 9100 (network-driver.ts).
 * - Each job has a time limit; on timeout its resources are released and the
 *   queue moves on.
 * - Every outcome is a PrintResult with a PrintErrorCode, and every job is
 *   written to the print log. A ticket Windows holds (offline, out of paper)
 *   comes back as a warning with the reason. Nothing is retried
 *   automatically: a printer that received part of a ticket must not print it
 *   twice.
 */
import type {
  PrintErrorCode,
  PrinterCheckResult,
  PrinterTarget,
  PrintLogEntry,
  PrintResult,
  TicketPrintJob,
} from '@posshope/shared';
import type { PrintLog } from './print-log.js';
import { PrintTimeoutError, createSerialQueue, type SerialQueue } from './serial-queue.js';

/** A failure with its code, thrown by the steps and turned into a PrintResult here. */
export class PrintError extends Error {
  constructor(
    readonly code: PrintErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PrintError';
  }
}

export interface ManagerSteps<Bitmap> {
  /** Renders the ticket. Throws PrintError('EMPTY_TICKET') when it is blank. */
  render(html: string, paperWidthMm: number, signal: AbortSignal): Promise<Bitmap>;
  /** The printer's command bytes for `copies` tickets. */
  encode(bitmap: Bitmap, copies: number): Buffer;
  windows: {
    /** Resolves with a warning while Windows holds the ticket. */
    send(
      printer: string,
      document: string,
      data: Buffer,
      signal: AbortSignal,
    ): Promise<string | null>;
    check(printer: string): Promise<PrinterCheckResult>;
  };
  network: {
    send(host: string, port: number, data: Buffer, signal: AbortSignal): Promise<string | null>;
    check(host: string, port: number): Promise<PrinterCheckResult>;
  };
  log: () => PrintLog;
  timeoutMs?: number;
}

const MAX_HTML_CHARS = 2_000_000;
const DOCUMENT_NAME = 'Corner POS ticket';

function clampCopies(copies: number | undefined): number {
  return Math.min(Math.max(Math.trunc(copies ?? 1), 1), 5);
}

export function failure(code: PrintErrorCode, error: string): PrintResult {
  return { ok: false, code, cancelled: code === 'CANCELLED', error };
}

function toFailure(error: unknown, target: string): PrintResult {
  if (error instanceof PrintError) return failure(error.code, error.message);
  if (error instanceof PrintTimeoutError) {
    return failure(
      'TIMEOUT',
      `${error.message}. Check that "${target}" is switched on and connected.`,
    );
  }
  return failure('PRINT_FAILED', error instanceof Error ? error.message : 'Printing failed');
}

type DescribedTarget =
  | { ok: true; key: string; label: string; kind: PrintLogEntry['kind'] }
  | { ok: false; reason: string; label: string; kind: PrintLogEntry['kind'] };

/** A target checked and named, or the reason it is unusable. */
function describeTarget(target: PrinterTarget | undefined): DescribedTarget {
  if (target?.kind === 'windows') {
    const name = typeof target.deviceName === 'string' ? target.deviceName.trim() : '';
    return name
      ? { ok: true, key: `windows:${name.toLowerCase()}`, label: name, kind: 'windows' }
      : {
          ok: false,
          reason: 'No Windows printer name is set',
          label: 'unnamed printer',
          kind: 'windows',
        };
  }
  if (target?.kind === 'network') {
    const host = typeof target.host === 'string' ? target.host.trim() : '';
    const port = Math.trunc(target.port);
    const label = `${host}:${port}`;
    return host && port >= 1 && port <= 65_535
      ? { ok: true, key: `network:${host.toLowerCase()}:${port}`, label, kind: 'network' }
      : { ok: false, reason: 'Invalid printer address', label, kind: 'network' };
  }
  return { ok: false, reason: 'Unknown printer type', label: 'unknown printer', kind: 'windows' };
}

export class ParallelPrintManager<Bitmap> {
  private readonly queues = new Map<string, SerialQueue>();
  private readonly timeoutMs: number;

  constructor(private readonly steps: ManagerSteps<Bitmap>) {
    this.timeoutMs = steps.timeoutMs ?? 45_000;
  }

  /** Jobs waiting or printing, per physical printer (diagnostics and tests). */
  pending(): Record<string, number> {
    return Object.fromEntries([...this.queues].map(([key, queue]) => [key, queue.size]));
  }

  private queueFor(key: string): SerialQueue {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = createSerialQueue();
      this.queues.set(key, queue);
    }
    return queue;
  }

  private record(
    target: string,
    kind: PrintLogEntry['kind'],
    result: PrintResult,
    timing: { waitedMs: number; ranMs: number },
  ): PrintResult {
    this.steps.log().record({
      target,
      kind,
      ok: result.ok,
      error: result.ok ? null : result.error,
      warning: result.ok ? (result.warning ?? null) : null,
      ...timing,
    });
    return result;
  }

  async printTicket(job: TicketPrintJob): Promise<PrintResult> {
    const target = describeTarget(job?.target);
    const none = { waitedMs: 0, ranMs: 0 };
    if (!target.ok)
      return this.record(target.label, target.kind, failure('INVALID_JOB', target.reason), none);
    if (typeof job.html !== 'string' || job.html.length === 0 || job.html.length > MAX_HTML_CHARS) {
      return this.record(
        target.label,
        target.kind,
        failure('INVALID_JOB', 'The ticket document is empty or too large'),
        none,
      );
    }
    const paperWidthMm = job.paperWidthMm === 58 ? 58 : 80;
    const copies = clampCopies(job.copies);
    const destination = job.target;
    const abort = new AbortController();
    // Queued synchronously, keyed by the printer, so each printer's tickets
    // print in the order the till sent them.
    const queue = this.queueFor(target.key);
    try {
      const { value, waitedMs, ranMs } = await queue.run(
        async (): Promise<PrintResult> => {
          const bitmap = await this.steps.render(job.html, paperWidthMm, abort.signal);
          const data = this.steps.encode(bitmap, copies);
          const warning =
            destination.kind === 'windows'
              ? await this.steps.windows.send(target.label, DOCUMENT_NAME, data, abort.signal)
              : await this.steps.network.send(
                  destination.host.trim(),
                  Math.trunc(destination.port),
                  data,
                  abort.signal,
                );
          return warning ? { ok: true, warning } : { ok: true };
        },
        { timeoutMs: this.timeoutMs, onTimeout: () => abort.abort() },
      );
      return this.record(target.label, target.kind, value, { waitedMs, ranMs });
    } catch (error) {
      return this.record(target.label, target.kind, toFailure(error, target.label), none);
    }
  }

  /** Checks every printer at once. */
  check(targets: readonly PrinterTarget[]): Promise<PrinterCheckResult[]> {
    return Promise.all(
      targets.map(async (target): Promise<PrinterCheckResult> => {
        const described = describeTarget(target);
        if (!described.ok) {
          return {
            target: described.label,
            state: 'error',
            summary: described.reason,
            details: [],
          };
        }
        try {
          return target.kind === 'windows'
            ? await this.steps.windows.check(described.label)
            : await this.steps.network.check(target.host.trim(), Math.trunc(target.port));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { target: described.label, state: 'error', summary: message, details: [] };
        }
      }),
    );
  }
}
