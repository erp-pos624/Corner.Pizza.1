/**
 * Renders a station ticket to a black-and-white bitmap at the printer's own
 * resolution (8 dots per mm), using the saved ticket layout. The bitmap is
 * sent to the printer as ESC/POS raster data (escpos.ts), so what prints is
 * exactly what was laid out, Arabic and logo included, with no driver
 * rendering in between. Blank rows above the first printed line are cut.
 */
import { BrowserWindow, type NativeImage } from 'electron';
import { PrintError } from './manager.js';
import {
  END_MARKER_CSS_PX,
  cropToInk,
  rasterPlan,
  takeEndMarker,
  toMonochrome,
  type MonoResult,
} from './raster.js';

export type TicketBitmap = Pick<MonoResult, 'pixels' | 'width' | 'height'>;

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

export async function renderTicket(
  html: string,
  paperWidthMm: number,
  signal: AbortSignal,
): Promise<TicketBitmap> {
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
    // A small green square in the bottom left corner, inside the ticket's
    // blank bottom padding: a captured frame is complete only when it shows.
    await window.webContents.executeJavaScript(
      `(() => {
        const mark = document.createElement('div');
        mark.style.cssText = 'position:absolute;left:0;width:${END_MARKER_CSS_PX}px;height:${END_MARKER_CSS_PX}px;background:#00ff00;margin:0;padding:0';
        mark.style.top = (${info.height} - ${END_MARKER_CSS_PX}) + 'px';
        document.body.appendChild(mark);
      })()`,
      true,
    );
    const height = Math.min(Math.ceil(info.height * plan.zoom), 16_000);
    window.setContentSize(plan.dots, height);
    // After the resize Chromium first hands over full-size frames in which
    // only the old 400-pixel-high area is painted; the rest follows a few
    // frames later (later still when three tickets render at once). Only a
    // frame showing the end marker is used. A ticket that never paints
    // completely, or comes out blank, is refused, never printed short.
    const markerDots = END_MARKER_CSS_PX * plan.zoom;
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline && !signal.aborted) {
      let frame = await nextFrame(window, plan.dots, height);
      if (frame.getSize().width !== plan.dots)
        frame = frame.resize({ width: plan.dots, quality: 'best' });
      const { width, height: frameHeight } = frame.getSize();
      const bgra = frame.toBitmap();
      if (!takeEndMarker(bgra, width, frameHeight, markerDots)) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        continue;
      }
      const cropped = cropToInk(toMonochrome(bgra, width, frameHeight));
      if (!cropped)
        throw new PrintError('EMPTY_TICKET', 'The ticket rendered blank, so nothing was printed');
      return cropped;
    }
    throw new PrintError(
      'PRINT_FAILED',
      'The ticket did not finish rendering, so nothing was printed',
    );
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}
