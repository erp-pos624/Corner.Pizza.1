/**
 * ParallelPrintManager: the one place station tickets are printed.
 *
 * Every station job (Windows or network printer) goes through `printWindows`
 * or `printNetwork`, which share one lifecycle:
 *
 *   validate -> queue for its physical printer -> prepare -> hand off -> log
 *
 * - One queue per physical printer. Jobs for the same printer print in the
 *   order they arrive; different printers work in parallel, so a slow or
 *   offline printer never holds up the others. Two stations saved with the
 *   same Windows printer share its queue.
 * - Windows tickets are rendered to a picture in parallel (see raster.ts),
 *   but the moment each one is handed to the Windows spooler is serialized:
 *   Chromium drops overlapping silent prints without an error (in 0.2.0 only
 *   the last printer of each order printed). The hand-off itself is short.
 * - Each job has a time limit; on timeout its resources are released and the
 *   queue moves on.
 * - Every outcome is a PrintResult with a PrintErrorCode, and every job is
 *   written to the print log. Nothing is retried automatically: a printer
 *   that has received part of a ticket must not print it twice.
 */
import type { PrintErrorCode, PrintLogEntry, PrintResult } from '@posshope/shared';
import type { PrintLog } from './print-log.js';
import { PrintTimeoutError, createSerialQueue, type SerialQueue } from './serial-queue.js';

/** A failure with its code, thrown by drivers and turned into a PrintResult here. */
export class PrintError extends Error {
  constructor(
    readonly code: PrintErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PrintError';
  }
}

/** A Windows printer as this computer knows it. */
export interface InstalledPrinter {
  /** The exact Windows name to print to. */
  name: string;
  /** What Windows reports is wrong (offline, out of paper...), if anything. */
  problem: string | null;
}

/** Electron-specific work for Windows printers (windows-driver.ts). */
export interface WindowsDriver<Prepared> {
  /** Finds the printer by name, ignoring letter case; null when not installed. */
  find(deviceName: string): Promise<InstalledPrinter | null>;
  /** Renders the ticket ready to print. Throws PrintError('EMPTY_TICKET') when blank. */
  prepare(html: string, paperWidthMm: number, signal: AbortSignal): Promise<Prepared>;
  /** Hands the prepared ticket to the Windows spooler. */
  handOff(
    prepared: Prepared,
    printer: InstalledPrinter,
    options: { paperWidthMm: number; copies: number },
    signal: AbortSignal,
  ): Promise<void>;
}

/** Network (ESC/POS) printers (network-driver.ts). */
export interface NetworkDriver {
  send(
    host: string,
    port: number,
    data: Buffer,
    copies: number,
    signal: AbortSignal,
  ): Promise<void>;
}

export interface WindowsTicket {
  deviceName: string;
  html: string;
  paperWidthMm: number;
  copies?: number;
}

export interface NetworkTicket {
  host: string;
  port: number;
  data: Buffer;
  copies?: number;
}

export interface ManagerOptions<Prepared> {
  windows: WindowsDriver<Prepared>;
  network: NetworkDriver;
  log: () => PrintLog;
  windowsTimeoutMs?: number;
  networkTimeoutMs?: number;
}

const MAX_HTML_CHARS = 2_000_000;
const MAX_RAW_BYTES = 512_000;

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

export class ParallelPrintManager<Prepared> {
  private readonly queues = new Map<string, SerialQueue>();
  /** The Windows spooler hand-off, one ticket at a time across all printers. */
  private readonly spoolerHandOff = createSerialQueue();
  private readonly windowsTimeoutMs: number;
  private readonly networkTimeoutMs: number;

  constructor(private readonly options: ManagerOptions<Prepared>) {
    this.windowsTimeoutMs = options.windowsTimeoutMs ?? 45_000;
    this.networkTimeoutMs = options.networkTimeoutMs ?? 20_000;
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
    this.options.log().record({
      target,
      kind,
      ok: result.ok,
      error: result.ok ? null : result.error,
      warning: result.ok ? (result.warning ?? null) : null,
      ...timing,
    });
    return result;
  }

  async printWindows(ticket: WindowsTicket): Promise<PrintResult> {
    const deviceName = typeof ticket.deviceName === 'string' ? ticket.deviceName.trim() : '';
    const target = deviceName || 'unnamed printer';
    if (!deviceName) {
      return this.record(
        target,
        'windows',
        failure('INVALID_JOB', 'No Windows printer name is set'),
        {
          waitedMs: 0,
          ranMs: 0,
        },
      );
    }
    if (
      typeof ticket.html !== 'string' ||
      ticket.html.length === 0 ||
      ticket.html.length > MAX_HTML_CHARS
    ) {
      return this.record(
        target,
        'windows',
        failure('INVALID_JOB', 'The ticket document is empty or too large'),
        { waitedMs: 0, ranMs: 0 },
      );
    }
    const paperWidthMm = ticket.paperWidthMm === 58 ? 58 : 80;
    const copies = clampCopies(ticket.copies);
    const abort = new AbortController();
    // Queued synchronously, keyed by the printer, so each printer's tickets
    // print in the order the till sent them.
    const queue = this.queueFor(`windows:${deviceName.toLowerCase()}`);
    try {
      const { value, waitedMs, ranMs } = await queue.run(
        async (): Promise<PrintResult> => {
          const printer = await this.options.windows.find(deviceName);
          if (!printer) {
            throw new PrintError(
              'NOT_INSTALLED',
              `Printer "${deviceName}" is not installed on this computer`,
            );
          }
          const prepared = await this.options.windows.prepare(
            ticket.html,
            paperWidthMm,
            abort.signal,
          );
          await this.spoolerHandOff.run(() =>
            this.options.windows.handOff(prepared, printer, { paperWidthMm, copies }, abort.signal),
          );
          // Windows keeps the job and prints it once the printer is back.
          return printer.problem
            ? {
                ok: true,
                warning: `"${printer.name}" ${printer.problem}. The ticket is waiting in the Windows print queue.`,
              }
            : { ok: true };
        },
        { timeoutMs: this.windowsTimeoutMs, onTimeout: () => abort.abort() },
      );
      return this.record(target, 'windows', value, { waitedMs, ranMs });
    } catch (error) {
      return this.record(target, 'windows', toFailure(error, target), { waitedMs: 0, ranMs: 0 });
    }
  }

  async printNetwork(ticket: NetworkTicket): Promise<PrintResult> {
    const host = typeof ticket.host === 'string' ? ticket.host.trim() : '';
    const port = Math.trunc(ticket.port);
    const target = `${host}:${port}`;
    if (!host || !(port >= 1 && port <= 65_535)) {
      return this.record(target, 'network', failure('INVALID_JOB', 'Invalid printer address'), {
        waitedMs: 0,
        ranMs: 0,
      });
    }
    if (ticket.data.length === 0 || ticket.data.length > MAX_RAW_BYTES) {
      return this.record(
        target,
        'network',
        failure('INVALID_JOB', 'The print job is empty or too large'),
        {
          waitedMs: 0,
          ranMs: 0,
        },
      );
    }
    const abort = new AbortController();
    const queue = this.queueFor(`network:${host.toLowerCase()}:${port}`);
    try {
      const { waitedMs, ranMs } = await queue.run(
        () =>
          this.options.network.send(
            host,
            port,
            ticket.data,
            clampCopies(ticket.copies),
            abort.signal,
          ),
        { timeoutMs: this.networkTimeoutMs, onTimeout: () => abort.abort() },
      );
      return this.record(target, 'network', { ok: true }, { waitedMs, ranMs });
    } catch (error) {
      return this.record(target, 'network', toFailure(error, target), { waitedMs: 0, ranMs: 0 });
    }
  }
}
