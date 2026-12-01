/**
 * Windows printers (USB, or any Windows printer port): the ticket's ESC/POS
 * bytes go to the spooler as RAW data through the printer's own print agent,
 * then the job is watched in the Windows queue until it has left it (printed)
 * or Windows reports why it is stuck (offline, out of paper, paused, error).
 */
import type { PrinterCheckResult } from '@posshope/shared';
import { PrintError } from './manager.js';
import {
  describeJob,
  describePrinter,
  describeWin32,
  printsDirectly,
  SpoolerError,
  SpoolerTimeout,
  type SpoolerAgent,
  type SpoolerJob,
} from './spooler-agent.js';

const JOB_PRINTED = 0x80;
const JOB_COMPLETE = 0x1000;

export interface WindowsPrinterOptions {
  /** The agent that sends this printer's tickets (one per printer). */
  agentFor: (printer: string) => SpoolerAgent;
  /** Separate agent for queue and status questions, so they never delay a ticket. */
  statusAgent: SpoolerAgent;
  /** How long a job is followed in the queue. */
  watchMs?: number;
  pollMs?: number;
}

function toPrintError(error: unknown, printer: string): PrintError {
  if (error instanceof SpoolerTimeout) {
    // The agent carries on with it: the ticket may still print once the
    // printer responds, so the till is not told it is lost.
    return new PrintError(
      'PRINT_FAILED',
      `"${printer}": ${error.message}. It may still print once the printer responds; check the printer before printing it again.`,
    );
  }
  if (error instanceof SpoolerError) {
    if (error.win32 === 1801) {
      return new PrintError(
        'NOT_INSTALLED',
        `Printer "${printer}" is not installed on this computer`,
      );
    }
    const reason = error.win32 !== null ? describeWin32(error.stage, error.win32) : error.message;
    return new PrintError('PRINT_FAILED', `"${printer}": ${reason}`);
  }
  return new PrintError('PRINT_FAILED', error instanceof Error ? error.message : 'Printing failed');
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

export function createWindowsPrinter(options: WindowsPrinterOptions) {
  const watchMs = options.watchMs ?? 8_000;
  const pollMs = options.pollMs ?? 500;

  return {
    /**
     * Sends the ticket RAW and follows it in the queue. Resolves with a
     * warning while Windows holds it (it prints once the problem is fixed);
     * throws for anything that means it will not print.
     */
    async send(
      printer: string,
      document: string,
      data: Buffer,
      signal: AbortSignal,
    ): Promise<string | null> {
      let jobId: number;
      try {
        jobId = await options.agentFor(printer).print(printer, document, data);
      } catch (error) {
        // Windows already has the job and the printer is taking the data
        // slowly (or Windows prints to it directly and it is not taking it):
        // the ticket is not lost, it prints when the printer takes it.
        if (error instanceof SpoolerTimeout && error.jobId !== null) {
          return `"${printer}": the printer is taking the ticket slowly (Windows job ${error.jobId}, ${Math.round(error.elapsedMs / 1000)} s so far). It prints when the printer takes it; check that it is switched on and connected.`;
        }
        throw toPrintError(error, printer);
      }
      const deadline = Date.now() + watchMs;
      let job: SpoolerJob | null = null;
      while (Date.now() < deadline && !signal.aborted) {
        await sleep(pollMs, signal);
        try {
          job = await options.statusAgent.job(printer, jobId);
        } catch {
          return null; // the ticket was handed over; the queue just cannot be read
        }
        if (!job || (job.statusMask & (JOB_PRINTED | JOB_COMPLETE)) !== 0) return null;
        const reason = describeJob(job);
        if (reason) {
          return `"${printer}": waiting in the Windows print queue (${reason}). It prints once this is fixed.`;
        }
      }
      if (!job) return null;
      // Still queued: say what Windows knows about the printer (paused,
      // offline...), otherwise the likely causes.
      let problem: string | null = null;
      try {
        problem = describePrinter(await options.statusAgent.printer(printer));
      } catch {
        problem = null;
      }
      return problem
        ? `"${printer}": waiting in the Windows print queue (${problem}). It prints once this is fixed.`
        : `"${printer}": still waiting in the Windows print queue after ${Math.round(watchMs / 1000)} s (printer busy, disconnected or switched off?).`;
    },

    /** Everything Windows knows about the printer and its queue. */
    async check(printer: string): Promise<PrinterCheckResult> {
      try {
        const state = await options.statusAgent.printer(printer);
        if (!state.exists) {
          return {
            target: printer,
            state: 'error',
            summary: 'Not installed on this computer',
            details: [
              `Windows has no printer named "${printer}". Check the name in Windows Settings → Printers.`,
            ],
          };
        }
        const problem = describePrinter(state);
        const stuck = state.jobs
          .map((job) => ({ job, reason: describeJob(job) }))
          .filter((entry) => entry.reason !== null);
        const direct = printsDirectly(state);
        const details = [
          `Port: ${state.portName ?? 'unknown'} · Driver: ${state.driverName ?? 'unknown'}`,
          ...(direct
            ? [
                'Windows sends tickets straight to this printer without spooling them ("Print directly to the printer"). A slow or switched-off printer then holds each ticket; "Spool print documents" in the printer\'s Windows properties avoids that.',
              ]
            : []),
          state.jobs.length === 0
            ? 'Windows print queue: empty.'
            : `Windows print queue: ${state.jobs.length} job(s) waiting.`,
          ...stuck.map(
            ({ job, reason }) => `Job ${job.id} (${job.document || 'ticket'}) is stuck: ${reason}.`,
          ),
        ];
        if (problem || stuck.length > 0) {
          return {
            target: printer,
            state:
              problem && /offline|not installed|out of paper|cover open|jam|stopped/u.test(problem)
                ? 'error'
                : 'warning',
            summary: problem
              ? problem.charAt(0).toUpperCase() + problem.slice(1)
              : `${stuck.length} ticket(s) stuck in the queue`,
            details,
          };
        }
        // Tickets queued with no reason Windows can name: the printer is not
        // taking them (disconnected, switched off, busy).
        if (state.jobs.length > 0) {
          return {
            target: printer,
            state: 'warning',
            summary: `${state.jobs.length} ticket(s) waiting in the Windows queue`,
            details: [
              ...details,
              'The printer is not taking tickets: check that it is switched on, connected and has paper.',
            ],
          };
        }
        return { target: printer, state: 'ready', summary: 'Ready', details };
      } catch (error) {
        return {
          target: printer,
          state: 'error',
          summary: 'Could not read the printer',
          details: [error instanceof Error ? error.message : String(error)],
        };
      }
    },
  };
}

export type WindowsPrinter = ReturnType<typeof createWindowsPrinter>;
