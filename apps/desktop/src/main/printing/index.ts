/**
 * Printing for the desktop terminal: the only module that prints.
 *
 * - Station tickets (silent): IPC printers:print-html / printers:print-raw
 *   -> ParallelPrintManager (manager.ts): one queue per physical printer,
 *   Windows tickets printed as pictures (windows-driver.ts), network tickets
 *   as ESC/POS (network-driver.ts).
 * - The screen the user is looking at (invoice, KDS ticket): IPC app:print
 *   -> the system print dialog (printScreen below).
 * - Diagnostics: printers:list (installed printers and their state) and
 *   printers:recent-jobs (the print log, also kept in print-log.jsonl).
 *
 * main.ts calls registerPrintingIpc once; nothing else calls webContents.print.
 */
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type {
  HtmlPrintJob,
  LocalPrinterInfo,
  PrintOptions,
  PrintResult,
  RawPrintJob,
} from '@posshope/shared';
import { ParallelPrintManager, failure } from './manager.js';
import { networkDriver } from './network-driver.js';
import { createPrintLog, type PrintLog } from './print-log.js';
import { printerProblem } from './printer-status.js';
import { createWindowsDriver } from './windows-driver.js';

/** The IPC channel names, from the shared preload contract. */
export interface PrintingChannels {
  appPrint: string;
  printersList: string;
  printersPrintHtml: string;
  printersPrintRaw: string;
  printersRecentJobs: string;
}

let printLog: PrintLog = createPrintLog(null);
/** The renderer that last asked to print; its webContents lists Windows printers. */
let lastSender: WebContents | null = null;

const windowsDriver = createWindowsDriver(() =>
  lastSender && !lastSender.isDestroyed() ? lastSender : null,
);

const manager = new ParallelPrintManager({
  windows: windowsDriver,
  network: networkDriver,
  log: () => printLog,
});

async function listPrinters(contents: WebContents): Promise<LocalPrinterInfo[]> {
  windowsDriver.forget(); // the dashboard is asking: always fresh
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

function decodeRaw(job: RawPrintJob): Buffer {
  try {
    return Buffer.from(typeof job.dataBase64 === 'string' ? job.dataBase64 : '', 'base64');
  } catch {
    return Buffer.alloc(0);
  }
}

/** Registers every print IPC handler and starts the print log. */
export function registerPrintingIpc(
  ipcMain: IpcMain,
  channels: PrintingChannels,
  logFile: string,
): void {
  printLog = createPrintLog(logFile);

  ipcMain.handle(channels.appPrint, (event: IpcMainInvokeEvent, options?: PrintOptions) =>
    printScreen(event.sender, options),
  );
  ipcMain.handle(channels.printersList, (event: IpcMainInvokeEvent) => {
    lastSender = event.sender;
    return listPrinters(event.sender);
  });
  ipcMain.handle(channels.printersPrintHtml, (event: IpcMainInvokeEvent, job: HtmlPrintJob) => {
    lastSender = event.sender;
    return manager.printWindows(job);
  });
  ipcMain.handle(channels.printersPrintRaw, (_event: IpcMainInvokeEvent, job: RawPrintJob) =>
    manager.printNetwork({
      host: job.host,
      port: job.port,
      data: decodeRaw(job),
      copies: job.copies,
    }),
  );
  ipcMain.handle(channels.printersRecentJobs, () => printLog.recent());
}
