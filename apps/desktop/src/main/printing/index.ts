/**
 * Printing for the desktop terminal: the only module that prints.
 *
 * - Station tickets: IPC printers:print-ticket -> ParallelPrintManager
 *   (manager.ts): one queue per physical printer; each ticket is rendered to a
 *   1-bit bitmap (renderer.ts), encoded as ESC/POS (escpos.ts) and sent RAW to
 *   the printer: through the Windows spooler by the print agent
 *   (spooler-agent.ts, windows-printer.ts) or over TCP 9100
 *   (network-driver.ts). No printer driver renders a ticket.
 * - The screen the user is looking at (invoice, KDS ticket): IPC app:print
 *   -> the system print dialog (printScreen below).
 * - Diagnostics: printers:list (installed printers), printers:check (state,
 *   queue and stuck jobs per printer) and printers:recent-jobs (the print log,
 *   also kept in print-log.jsonl).
 *
 * main.ts calls registerPrintingIpc once; nothing else prints.
 */
import { join } from 'node:path';
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type {
  LocalPrinterInfo,
  PrinterTarget,
  PrintOptions,
  PrintResult,
  TicketPrintJob,
} from '@posshope/shared';
import { encodeTicket, packBits } from './escpos.js';
import { ParallelPrintManager, failure } from './manager.js';
import { checkNetworkPrinter, sendToNetworkPrinter } from './network-driver.js';
import { createPrintLog, type PrintLog } from './print-log.js';
import { printerProblem } from './printer-status.js';
import { renderTicket } from './renderer.js';
import { createSpoolerAgent } from './spooler-agent.js';
import { createWindowsPrinter, type WindowsPrinter } from './windows-printer.js';

/** The IPC channel names, from the shared preload contract. */
export interface PrintingChannels {
  appPrint: string;
  printersList: string;
  printersPrintTicket: string;
  printersCheck: string;
  printersRecentJobs: string;
}

let printLog: PrintLog = createPrintLog(null);
let windowsPrinter: WindowsPrinter | null = null;

const manager = new ParallelPrintManager({
  render: renderTicket,
  encode: (bitmap, copies) => encodeTicket(packBits(bitmap), copies),
  windows: {
    send: (printer, document, data, signal) =>
      windowsPrinter!.send(printer, document, data, signal),
    check: (printer) => windowsPrinter!.check(printer),
  },
  network: { send: sendToNetworkPrinter, check: checkNetworkPrinter },
  log: () => printLog,
});

async function listPrinters(contents: WebContents): Promise<LocalPrinterInfo[]> {
  const printers = await contents.getPrintersAsync();
  return printers.map((printer) => ({
    name: printer.name,
    displayName: printer.displayName || printer.name,
    isDefault: Boolean((printer as { isDefault?: boolean }).isDefault),
    problem: printerProblem(printer.status),
  }));
}

/**
 * Prints the page the user is looking at through the system dialog. The
 * renderer lays the document out (print CSS hides the rest); a receipt sized
 * to its content prints as one page instead of "pages 1-4".
 */
function printScreen(contents: WebContents, options?: PrintOptions): Promise<PrintResult> {
  const startedAt = Date.now();
  return new Promise<PrintResult>((resolve) => {
    const pageSize = options?.pageSize;
    contents.print(
      {
        silent: false,
        printBackground: options?.printBackground ?? true,
        ...(pageSize && pageSize.widthMm > 0 && pageSize.heightMm > 0
          ? {
              pageSize: {
                width: Math.round(pageSize.widthMm * 1000),
                height: Math.round(Math.min(pageSize.heightMm, 3000) * 1000),
              },
              margins: { marginType: 'none' as const },
            }
          : {}),
      },
      (success, failureReason) => {
        const result: PrintResult = success
          ? { ok: true }
          : /cancel/iu.test(failureReason ?? '')
            ? failure('CANCELLED', failureReason || 'Printing was cancelled')
            : failure(
                'PRINT_FAILED',
                failureReason ||
                  (options?.language === 'ar'
                    ? 'تعذر إتمام الطباعة'
                    : 'Printing could not be completed'),
              );
        // A cancelled dialog is the user's choice, not a print problem.
        if (!(!result.ok && result.cancelled)) {
          printLog.record({
            target: 'print dialog',
            kind: 'dialog',
            ok: result.ok,
            error: result.ok ? null : result.error,
            warning: null,
            waitedMs: 0,
            ranMs: Date.now() - startedAt,
          });
        }
        resolve(result);
      },
    );
  });
}

/** Registers every print IPC handler, starts the print log and prepares the print agents. */
export function registerPrintingIpc(
  ipcMain: IpcMain,
  channels: PrintingChannels,
  dataDir: string,
): void {
  printLog = createPrintLog(join(dataDir, 'logs', 'print-log.jsonl'));
  // Two agents (started on first use): tickets never wait behind status checks.
  const scriptDir = join(dataDir, 'print-agent');
  windowsPrinter = createWindowsPrinter({
    printAgent: createSpoolerAgent({ scriptDir }),
    statusAgent: createSpoolerAgent({ scriptDir }),
  });

  ipcMain.handle(channels.appPrint, (event: IpcMainInvokeEvent, options?: PrintOptions) =>
    printScreen(event.sender, options),
  );
  ipcMain.handle(channels.printersList, (event: IpcMainInvokeEvent) => listPrinters(event.sender));
  ipcMain.handle(channels.printersPrintTicket, (_event: IpcMainInvokeEvent, job: TicketPrintJob) =>
    manager.printTicket(job),
  );
  ipcMain.handle(channels.printersCheck, (_event: IpcMainInvokeEvent, targets: PrinterTarget[]) =>
    manager.check(Array.isArray(targets) ? targets.slice(0, 20) : []),
  );
  ipcMain.handle(channels.printersRecentJobs, () => printLog.recent());
}
