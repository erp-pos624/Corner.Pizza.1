/**
 * Windows printers: finds the installed printer, renders the ticket to a
 * black-and-white picture at the printer's resolution and hands it to the
 * Windows spooler. Thermal drivers drop the text Chromium prints silently
 * (blank slips; only images printed), so tickets are always printed as a
 * picture; see raster.ts. Queues, timeouts and logging live in manager.ts.
 */
import { BrowserWindow, nativeImage, type NativeImage, type WebContents } from 'electron';
import { PrintError, type InstalledPrinter, type WindowsDriver } from './manager.js';
import { printerProblem } from './printer-status.js';
import { cropToInk, pageHeightMicrons, rasterPlan, toMonochrome } from './raster.js';

/** A ticket rendered and ready to print as a picture. */
export interface TicketPicture {
  png: Buffer;
  width: number;
  height: number;
  printableMm: number;
}

/**
 * Installed printers and their Windows status, looked up at most every 5 s
 * (a printer can be switched off or run out of paper at any time).
 */
const INSTALLED_TTL_MS = 5_000;

export function createWindowsDriver(
  contents: () => WebContents | null,
): WindowsDriver<TicketPicture> & {
  forget(): void;
} {
  let cache: { at: number; printers: Promise<Map<string, InstalledPrinter>> } | null = null;

  const installed = (): Promise<Map<string, InstalledPrinter>> => {
    const now = Date.now();
    if (cache && now - cache.at < INSTALLED_TTL_MS) return cache.printers;
    const source = contents();
    const printers = source
      ? source
          .getPrintersAsync()
          .then(
            (list) =>
              new Map(
                list.map((printer) => [
                  printer.name.trim().toLowerCase(),
                  { name: printer.name, problem: printerProblem(printer.status) },
                ]),
              ),
          )
          .catch(() => new Map<string, InstalledPrinter>())
      : Promise.resolve(new Map<string, InstalledPrinter>());
    cache = { at: now, printers };
    return printers;
  };

  return {
    forget() {
      cache = null;
    },
    async find(deviceName) {
      return (await installed()).get(deviceName.trim().toLowerCase()) ?? null;
    },
    prepare: rasterizeTicket,
    handOff: printPicture,
  };
}

function hiddenWindow(
  signal: AbortSignal,
  options: { offscreen: boolean; width: number; height: number; zoom?: number },
): BrowserWindow {
  if (signal.aborted) throw new PrintError('TIMEOUT', 'The print job was stopped');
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
  // A timed-out job releases its window at once.
  const release = (): void => {
    if (!window.isDestroyed()) window.destroy();
  };
  signal.addEventListener('abort', release, { once: true });
  window.once('closed', () => signal.removeEventListener('abort', release));
  // The document never navigates or opens anything.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  return window;
}

/**
 * Waits until the ticket is really ready: web fonts loaded, images decoded
 * and two frames laid out. Reports its height and how much it holds.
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
    throw new PrintError('EMPTY_TICKET', 'The ticket has no content, so nothing was printed');
  }
  return info;
}

/** The next full frame painted at the expected size (offscreen windows only). */
function nextFrame(window: BrowserWindow, width: number, height: number): Promise<NativeImage> {
  return new Promise((resolve, reject) => {
    const contents = window.webContents;
    const timer = setTimeout(() => {
      contents.removeListener('paint', onPaint);
      reject(new PrintError('PRINT_FAILED', 'The ticket did not finish rendering'));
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
  html: string,
  paperWidthMm: number,
  signal: AbortSignal,
): Promise<TicketPicture> {
  const plan = rasterPlan(paperWidthMm);
  const window = hiddenWindow(signal, {
    offscreen: true,
    width: plan.dots,
    height: 400,
    zoom: plan.zoom,
  });
  try {
    window.webContents.setFrameRate(30);
    const info = await loadTicket(window, html);
    // No scrollbar may eat into the ticket's width.
    await window.webContents.insertCSS('html, body { overflow: hidden !important; }');
    const height = Math.min(Math.ceil(info.height * plan.zoom) + 2, 16_000);
    window.setContentSize(plan.dots, height);
    // The ticket was laid out before the resize; a capture that still comes
    // back blank was taken before the new frame was painted, so wait for the
    // next frames (rendering three tickets at once makes this more likely).
    // A ticket that is still blank after that is refused, never printed.
    let cropped: ReturnType<typeof cropToInk> = null;
    for (let attempt = 0; attempt < 3 && !cropped; attempt += 1) {
      let frame = await nextFrame(window, plan.dots, height);
      if (frame.getSize().width !== plan.dots)
        frame = frame.resize({ width: plan.dots, quality: 'best' });
      const { width, height: frameHeight } = frame.getSize();
      cropped = cropToInk(toMonochrome(frame.toBitmap(), width, frameHeight));
    }
    if (!cropped)
      throw new PrintError('EMPTY_TICKET', 'The ticket rendered blank, so nothing was printed');
    const png = nativeImage
      .createFromBitmap(cropped.pixels, { width: cropped.width, height: cropped.height })
      .toPNG();
    return { png, width: cropped.width, height: cropped.height, printableMm: plan.printableMm };
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

async function printPicture(
  picture: TicketPicture,
  printer: InstalledPrinter,
  options: { paperWidthMm: number; copies: number },
  signal: AbortSignal,
): Promise<void> {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@page { margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
img { display: block; width: ${picture.printableMm}mm; height: auto; margin: 0 auto; image-rendering: pixelated; }
</style></head><body><img src="data:image/png;base64,${picture.png.toString('base64')}" alt=""></body></html>`;
  const window = hiddenWindow(signal, { offscreen: false, width: 400, height: 800 });
  try {
    await loadTicket(window, html);
    await new Promise<void>((resolve, reject) => {
      window.webContents.print(
        {
          silent: true,
          printBackground: true,
          copies: options.copies,
          margins: { marginType: 'none' },
          pageSize: {
            width: options.paperWidthMm * 1000,
            height: pageHeightMicrons(picture.width, picture.height, picture.printableMm),
          },
          deviceName: printer.name,
        },
        (success, reason) =>
          success
            ? resolve()
            : reject(
                new PrintError(
                  /cancel/iu.test(reason ?? '') ? 'CANCELLED' : 'PRINT_FAILED',
                  reason || 'Printing failed',
                ),
              ),
      );
    });
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}
