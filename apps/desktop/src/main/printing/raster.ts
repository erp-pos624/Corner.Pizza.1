/**
 * Turns a rendered ticket into a black-and-white bitmap at the thermal head's
 * resolution (8 dots per mm), ready to be sent as ESC/POS raster data
 * (escpos.ts). Pure black and white keeps every stroke solid on the paper,
 * and the blank rows above the first printed line are cut so the ticket
 * starts at the top of the slip.
 */

/** Thermal heads print 8 dots per millimetre (203 dpi). */
export const DOTS_PER_MM = 8;
const CSS_PX_PER_MM = 96 / 25.4;

export interface RasterPlan {
  /** Printable width of the roll, in millimetres. */
  printableMm: number;
  /** Bitmap width in printer dots. */
  dots: number;
  /** Zoom that makes the ticket's printable width exactly `dots` pixels wide. */
  zoom: number;
}

export function rasterPlan(paperWidthMm: number): RasterPlan {
  const printableMm = paperWidthMm === 58 ? 48 : 72;
  const dots = printableMm * DOTS_PER_MM;
  return { printableMm, dots, zoom: dots / (printableMm * CSS_PX_PER_MM) };
}

export interface MonoResult {
  /** BGRA pixels, every pixel pure black or pure white. */
  pixels: Buffer;
  width: number;
  height: number;
  /** First and last rows with any black, or -1 when the bitmap is blank. */
  firstInkRow: number;
  lastInkRow: number;
}

/**
 * Reduces a BGRA bitmap to pure black and white. Anything darker than
 * `threshold` (0-255 luminance) becomes black, so anti-aliased grey edges
 * print as solid dots instead of being dithered into faint, fuzzy text.
 */
export function toMonochrome(
  bgra: Buffer,
  width: number,
  height: number,
  threshold = 170,
): MonoResult {
  const pixels = Buffer.alloc(width * height * 4);
  let firstInkRow = -1;
  let lastInkRow = -1;
  for (let y = 0; y < height; y += 1) {
    let rowHasInk = false;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const alpha = bgra[i + 3] ?? 255;
      const luminance =
        alpha < 128
          ? 255
          : 0.114 * (bgra[i] ?? 255) + 0.587 * (bgra[i + 1] ?? 255) + 0.299 * (bgra[i + 2] ?? 255);
      const value = luminance < threshold ? 0 : 255;
      if (value === 0) rowHasInk = true;
      pixels[i] = value;
      pixels[i + 1] = value;
      pixels[i + 2] = value;
      pixels[i + 3] = 255;
    }
    if (rowHasInk) {
      if (firstInkRow < 0) firstInkRow = y;
      lastInkRow = y;
    }
  }
  return { pixels, width, height, firstInkRow, lastInkRow };
}

/**
 * Cuts the blank paper above the first printed row (keeping `topRows`) and
 * below the last one (keeping `bottomRows`), so the ticket starts right at the
 * top of the slip. The printer's "feed to cutter" adds the paper the cut needs,
 * so 1 mm below the last line is enough. Returns null for a blank bitmap:
 * nothing must be printed.
 */
export function cropToInk(
  mono: MonoResult,
  topRows = 0,
  bottomRows = DOTS_PER_MM,
): { pixels: Buffer; width: number; height: number } | null {
  if (mono.firstInkRow < 0) return null;
  const start = Math.max(mono.firstInkRow - topRows, 0);
  const inkEnd = mono.lastInkRow + 1;
  const end = Math.min(inkEnd + bottomRows, mono.height);
  const rowBytes = mono.width * 4;
  const pixels = Buffer.alloc(
    (end - start + Math.max(inkEnd + bottomRows - mono.height, 0)) * rowBytes,
    255,
  );
  mono.pixels.copy(pixels, 0, start * rowBytes, end * rowBytes);
  return { pixels, width: mono.width, height: pixels.length / rowBytes };
}
