/**
 * Silent printing for the desktop terminal.
 *
 * - `printHtml` renders a self-contained receipt document in a hidden,
 *   sandboxed window and sends it to a named Windows printer (no dialog).
 * - `printRaw` streams ESC/POS bytes to a network printer on port 9100.
 *
 * Both validate their input: only installed printer names are accepted, and
 * raw jobs only go to private LAN addresses, so a compromised page cannot
 * use the terminal to reach arbitrary hosts.
 *
 * Windows jobs run strictly one at a time (see print-queue.ts): printing
 * several hidden windows at once dropped every station ticket but the last.
 * Network jobs run one at a time per printer address. Every job is logged
 * (print-log.ts) with the printer's Windows status.
 */
import { BrowserWindow, nativeImage, type NativeImage, type WebContents } from 'electron';
import { Socket } from 'node:net';
import { isIP } from 'node:net';
import type {
  HtmlPrintJob,
  LocalPrinterInfo,
  PrintLogEntry,
  PrintResult,
  RawPrintJob,
} from '@posshope/shared';
import { createPrintLog, type PrintLog } from './print-log.js';
import { PrintTimeoutError, createKeyedQueues, createSerialQueue } from './print-queue.js';
import { printerProblem } from './printer-status.js';
import { cropToInk, pageHeightMicrons, rasterPlan, toMonochrome } from './raster.js';

const MAX_HTML_BYTES = 2_000_000;
const MAX_RAW_BYTES = 512_000;
/** A Windows job that has not been handed to the spooler by then is abandoned. */
const HTML_TIMEOUT_MS = 45_000;
const RAW_TIMEOUT_MS = 15_000;

const htmlQueue = createSerialQueue(HTML_TIMEOUT_MS);
const rawQueueFor = createKeyedQueues(RAW_TIMEOUT_MS);
let printLog: PrintLog = createPrintLog(null);

/** Called once at start-up with the file to append the print log to. */
export function configurePrintLog(filePath: string): void {
  printLog = createPrintLog(filePath);
}

export function recentPrintJobs(): PrintLogEntry[] {
  return printLog.recent();
}

/**
 * Installed printers with their Windows status. Status changes (a printer
 * switched off, out of paper), so the list is reused for 5 s at most; jobs of
 * the same order share one lookup.
 */
const INSTALLED_TTL_MS = 5_000;
let installedCache: { at: number; printers: Promise<Map<string, number>> } | null = null;

function installedPrinters(contents: WebContents): Promise<Map<string, number>> {
  const now = Date.now();
  if (installedCache && now - installedCache.at < INSTALLED_TTL_MS) return installedCache.printers;
  const printers = contents
    .getPrintersAsync()
    .then((list) => new Map(list.map((printer) => [printer.name, Number(printer.status ?? 0)])))
    .catch(() => new Map<string, number>());
  installedCache = { at: now, printers };
  return printers;
}

export async function listPrinters(contents: WebContents): Promise<LocalPrinterInfo[]> {
  installedCache = null; // the dashboard is asking: always fresh
  const printers = await contents.getPrintersAsync();
  return printers.map((printer) => ({
    name: printer.name,
    displayName: printer.displayName || printer.name,
    isDefault: Boolean((printer as { isDefault?: boolean }).isDefault),
    problem: printerProblem(printer.status),
  }));
}

function failure(error: string): PrintResult {
  return { ok: false, cancelled: /cancel/iu.test(error), error };
}

function logResult(
  target: string,
  kind: PrintLogEntry['kind'],
  result: PrintResult,
  timing: { waitedMs: number; ranMs: number },
): PrintResult {
  printLog.record({
    target,
    kind,
    ok: result.ok,
    error: result.ok ? null : result.error,
    warning: result.ok ? (result.warning ?? null) : null,
    ...timing,
  });
  return result;
}

export async function printHtml(contents: WebContents, job: HtmlPrintJob): Promise<PrintResult> {
  const target = job.deviceName ?? 'print dialog';
  if (typeof job.html !== 'string' || job.html.length === 0 || job.html.length > MAX_HTML_BYTES) {
    return logResult(target, 'windows', failure('The receipt document is empty or too large'), {
      waitedMs: 0,
      ranMs: 0,
    });
  }
  let window: BrowserWindow | null = null;
  try {
    // Queued synchronously on arrival, so jobs print in the order the till sent them.
    const { value, waitedMs, ranMs } = await htmlQueue.run(
      () =>
        renderAndPrint(contents, job, (created) => {
          window = created;
        }),
      {
        onTimeout: () => {
          if (window && !window.isDestroyed()) window.destroy();
        },
      },
    );
    return logResult(target, 'windows', value, { waitedMs, ranMs });
  } catch (error) {
    const message =
      error instanceof PrintTimeoutError
        ? `${error.message}. Check that "${target}" is switched on and connected.`
        : error instanceof Error
          ? error.message
          : 'Printing failed';
    return logResult(target, 'windows', failure(message), { waitedMs: 0, ranMs: 0 });
  }
}

async function renderAndPrint(
  contents: WebContents,
  job: HtmlPrintJob,
  onWindow: (window: BrowserWindow) => void,
): Promise<PrintResult> {
  const copies = Math.min(Math.max(Math.trunc(job.copies ?? 1), 1), 5);
  let warning: string | undefined;
  if (job.deviceName) {
    const installed = await installedPrinters(contents);
    if (!installed.has(job.deviceName)) {
      return failure(`Printer "${job.deviceName}" is not installed on this computer`);
    }
    const problem = printerProblem(installed.get(job.deviceName));
    // Windows keeps the job and prints it once the printer is back.
    if (problem) warning = `"${job.deviceName}" ${problem}. The ticket is waiting in the Windows print queue.`;
  }
  const done = (outcome: PrintResult): PrintResult =>
    outcome.ok && warning ? { ok: true, warning } : outcome;

  // Station printing: render the ticket to a black-and-white picture at the
  // printer's resolution and print that (see raster.ts for why).
  if (job.silent && job.deviceName) {
    let picture: TicketPicture | null = null;
    try {
      picture = await rasterizeTicket(job, onWindow);
    } catch (error) {
      if (error instanceof EmptyTicketError) return failure(error.message);
      // Rendering to a picture failed on this machine: print the document directly.
      console.warn('[print] picture rendering failed, printing directly:', error);
    }
    if (picture) return done(await printPicture(job, picture, copies, onWindow));
  }
  return done(await printDocument(job, copies, onWindow));
}

/** A ticket rendered and ready to print as a picture. */
interface TicketPicture {
  png: Buffer;
  width: number;
  height: number;
  printableMm: number;
}

class EmptyTicketError extends Error {}

function hiddenWindow(onWindow: (window: BrowserWindow) => void, options: { offscreen: boolean; width: number; height: number; zoom?: number }): BrowserWindow {
  const window = new BrowserWindow({
    show: false,
    width: options.width,
    height: options.height,
    useContentSize: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: true,
      offscreen: options.offscreen,
      backgroundThrottling: false,
      ...(options.zoom ? { zoomFactor: options.zoom } : {}),
    },
  });
  onWindow(window);
  // The document never navigates or opens anything.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  return window;
}

/**
 * Waits until the ticket is really ready to print: web fonts loaded, images
 * decoded and two frames laid out. Reports its height and how much it holds.
 */
const READY_SCRIPT = `(async () => {
  try { await document.fonts.ready; } catch {}
  await Promise.all(Array.from(document.images).map((img) => img.decode().catch(() => undefined)));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return {
    height: Math.ceil(document.body.getBoundingClientRect().height),
    text: (document.body.innerText || '').trim().length,
    images: document.images.length,
  };
})()`;

interface ReadyInfo {
  height: number;
  text: number;
  images: number;
}

async function loadTicket(window: BrowserWindow, html: string): Promise<ReadyInfo> {
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  const info = (await window.webContents.executeJavaScript(READY_SCRIPT, true)) as ReadyInfo;
  if (!info || (info.text === 0 && info.images === 0)) {
    throw new EmptyTicketError('The ticket has no content, so nothing was printed');
  }
  return info;
}

/** The next full frame painted at the expected size (offscreen windows only). */
function nextFrame(window: BrowserWindow, width: number, height: number): Promise<NativeImage> {
  return new Promise((resolve, reject) => {
    const contents = window.webContents;
    const timer = setTimeout(() => {
      contents.removeListener('paint', onPaint);
      reject(new Error('The ticket did not finish rendering'));
    }, 8_000);
    const onPaint = (_event: unknown, _dirty: unknown, image: NativeImage): void => {
      const size = image.getSize();
      // Ignore frames painted before the resize (different shape).
      if (size.width === 0 || Math.abs(size.height / size.width - height / width) > 0.01) return;
      clearTimeout(timer);
      contents.removeListener('paint', onPaint);
      resolve(image);
    };
    contents.on('paint', onPaint);
    contents.invalidate();
  });
}

async function rasterizeTicket(
  job: HtmlPrintJob,
  onWindow: (window: BrowserWindow) => void,
): Promise<TicketPicture> {
  const plan = rasterPlan(job.paperWidthMm === 58 ? 58 : 80);
  const window = hiddenWindow(onWindow, { offscreen: true, width: plan.dots, height: 400, zoom: plan.zoom });
  try {
    window.webContents.setFrameRate(30);
    const info = await loadTicket(window, job.html);
    // No scrollbar may eat into the ticket's width.
    await window.webContents.insertCSS('html, body { overflow: hidden !important; }');
    const height = Math.min(Math.ceil(info.height * plan.zoom) + 2, 16_000);
    window.setContentSize(plan.dots, height);
    let frame = await nextFrame(window, plan.dots, height);
    if (frame.getSize().width !== plan.dots) frame = frame.resize({ width: plan.dots, quality: 'best' });
    const { width, height: frameHeight } = frame.getSize();
    const cropped = cropToInk(toMonochrome(frame.toBitmap(), width, frameHeight));
    if (!cropped) throw new EmptyTicketError('The ticket rendered blank, so nothing was printed');
    const png = nativeImage
      .createFromBitmap(cropped.pixels, { width: cropped.width, height: cropped.height })
      .toPNG();
    return { png, width: cropped.width, height: cropped.height, printableMm: plan.printableMm };
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

function printWith(window: BrowserWindow, job: HtmlPrintJob, copies: number, heightMicrons: number): Promise<PrintResult> {
  const width = job.paperWidthMm === 58 ? 58 : 80;
  return new Promise<PrintResult>((resolve) => {
    window.webContents.print(
      {
        silent: job.silent && Boolean(job.deviceName),
        printBackground: true,
        copies,
        margins: { marginType: 'none' },
        pageSize: { width: width * 1000, height: heightMicrons },
        ...(job.deviceName ? { deviceName: job.deviceName } : {}),
      },
      (success, reason) => resolve(success ? { ok: true } : failure(reason || 'Printing failed')),
    );
  });
}

async function printPicture(
  job: HtmlPrintJob,
  picture: TicketPicture,
  copies: number,
  onWindow: (window: BrowserWindow) => void,
): Promise<PrintResult> {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@page { margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
img { display: block; width: ${picture.printableMm}mm; height: auto; margin: 0 auto; image-rendering: pixelated; }
</style></head><body><img src="data:image/png;base64,${picture.png.toString('base64')}" alt=""></body></html>`;
  const window = hiddenWindow(onWindow, { offscreen: false, width: 400, height: 800 });
  try {
    await loadTicket(window, html);
    return await printWith(window, job, copies, pageHeightMicrons(picture.width, picture.height, picture.printableMm));
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

/** Prints the ticket document as it is (the print dialog, or the fallback). */
async function printDocument(
  job: HtmlPrintJob,
  copies: number,
  onWindow: (window: BrowserWindow) => void,
): Promise<PrintResult> {
  const window = hiddenWindow(onWindow, { offscreen: false, width: 400, height: 800 });
  try {
    const info = await loadTicket(window, job.html);
    // Page height follows the content so a thermal roll is not fed blank paper.
    const heightMicrons = Math.max(Math.ceil(((info.height || 600) * 25.4 * 1000) / 96) + 2000, 30_000);
    return await printWith(window, job, copies, heightMicrons);
  } catch (error) {
    if (error instanceof EmptyTicketError) return failure(error.message);
    throw error;
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

/** RFC 1918, link-local and loopback IPv4, or a bare LAN hostname. */
export function isLanTarget(host: string): boolean {
  const value = host.trim();
  if (isIP(value) === 4) {
    const [a = 0, b = 0] = value.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  // Hostnames without a dot (e.g. "KITCHEN-PRN") or *.local / *.lan resolve on the LAN.
  return /^[A-Za-z0-9-]{1,63}$/u.test(value) || /^[A-Za-z0-9.-]+\.(local|lan|home)$/u.test(value);
}

export async function printRaw(job: RawPrintJob): Promise<PrintResult> {
  const port = Math.trunc(job.port);
  const target = `${job.host}:${port}`;
  try {
    const { value, waitedMs, ranMs } = await rawQueueFor(target).run(() => sendRaw(job, port));
    return logResult(target, 'network', value, { waitedMs, ranMs });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Printing failed';
    return logResult(target, 'network', failure(`Printer ${target}: ${message}`), { waitedMs: 0, ranMs: 0 });
  }
}

function sendRaw(job: RawPrintJob, port: number): Promise<PrintResult> {
  if (!isLanTarget(job.host)) {
    return Promise.resolve(failure('Network printers must be on the local network (e.g. 192.168.x.x)'));
  }
  if (!(port >= 1 && port <= 65_535)) return Promise.resolve(failure('Invalid printer port'));
  let data: Buffer;
  try {
    data = Buffer.from(job.dataBase64, 'base64');
  } catch {
    return Promise.resolve(failure('Invalid print data'));
  }
  if (data.length === 0 || data.length > MAX_RAW_BYTES) {
    return Promise.resolve(failure('The print job is empty or too large'));
  }

  return new Promise<PrintResult>((resolve) => {
    const socket = new Socket();
    let settled = false;
    const finish = (result: PrintResult): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(6000);
    socket.once('timeout', () => finish(failure(`Printer ${job.host}:${port} did not answer`)));
    socket.once('error', (error) => finish(failure(`Printer ${job.host}:${port}: ${error.message}`)));
    socket.connect(port, job.host, () => {
      socket.end(data, () => finish({ ok: true }));
    });
  });
}
