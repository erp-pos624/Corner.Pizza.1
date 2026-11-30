/**
 * ESC/POS, the thermal printer's own command language.
 *
 * Every station ticket is sent as one raster image (`GS v 0`) followed by
 * "feed to the cutter and cut" (`GS V 66`). The printer prints the bits as
 * they are: no driver renders, scales or pages anything, Arabic and the logo
 * print exactly as laid out, and printing starts at the first printed line.
 */
import type { MonoResult } from './raster.js';

const ESC = 0x1b;
const GS = 0x1d;
const DLE = 0x10;
const EOT = 0x04;

/** Rows per raster command: small enough for cheap printers' buffers. */
export const BAND_ROWS = 256;

export interface PackedBitmap {
  /** Bytes per row (width / 8, rounded up). */
  bytesPerRow: number;
  rows: number;
  /** 1 bit per dot, most significant bit first, 1 = black. */
  data: Buffer;
}

/** Packs a black-and-white bitmap (see raster.ts) into printer dots. */
export function packBits(mono: Pick<MonoResult, 'pixels' | 'width' | 'height'>): PackedBitmap {
  const bytesPerRow = Math.ceil(mono.width / 8);
  const data = Buffer.alloc(bytesPerRow * mono.height);
  for (let y = 0; y < mono.height; y += 1) {
    for (let x = 0; x < mono.width; x += 1) {
      if (mono.pixels[(y * mono.width + x) * 4] === 0) {
        data[y * bytesPerRow + (x >> 3)]! |= 0x80 >> (x & 7);
      }
    }
  }
  return { bytesPerRow, rows: mono.height, data };
}

/** One ticket: initialise, the image in bands, feed to the cutter, cut. */
function ticketBytes(bitmap: PackedBitmap): Buffer {
  const parts: Buffer[] = [Buffer.from([ESC, 0x40])]; // ESC @: reset, no feed
  for (let start = 0; start < bitmap.rows; start += BAND_ROWS) {
    const rows = Math.min(BAND_ROWS, bitmap.rows - start);
    parts.push(
      Buffer.from([
        GS,
        0x76,
        0x30,
        0x00, // GS v 0, normal density
        bitmap.bytesPerRow & 0xff,
        bitmap.bytesPerRow >> 8,
        rows & 0xff,
        rows >> 8,
      ]),
      bitmap.data.subarray(start * bitmap.bytesPerRow, (start + rows) * bitmap.bytesPerRow),
    );
  }
  // GS V 66 0: feed the paper to the cutter, then cut (ignored without a cutter).
  parts.push(Buffer.from([GS, 0x56, 0x42, 0x00]));
  return Buffer.concat(parts);
}

/** The bytes for `copies` tickets, each cut separately. */
export function encodeTicket(bitmap: PackedBitmap, copies = 1): Buffer {
  const one = ticketBytes(bitmap);
  return Buffer.concat(Array.from({ length: Math.max(1, copies) }, () => one));
}

/** Real-time status requests (DLE EOT n), answered with one byte. */
export const STATUS_REQUESTS = {
  printer: Buffer.from([DLE, EOT, 1]),
  offlineCause: Buffer.from([DLE, EOT, 2]),
  paper: Buffer.from([DLE, EOT, 4]),
} as const;

export interface RealtimeStatus {
  offline: boolean;
  coverOpen: boolean;
  paperOut: boolean;
  paperNearEnd: boolean;
  error: boolean;
}

/** Reads the answers to the three DLE EOT requests (null = no answer). */
export function parseRealtimeStatus(answers: {
  printer: number | null;
  offlineCause: number | null;
  paper: number | null;
}): RealtimeStatus {
  const bit = (value: number | null, mask: number): boolean =>
    value !== null && (value & mask) !== 0;
  return {
    offline: bit(answers.printer, 0x08),
    coverOpen: bit(answers.offlineCause, 0x04),
    error: bit(answers.offlineCause, 0x40),
    paperOut: bit(answers.paper, 0x60),
    paperNearEnd: bit(answers.paper, 0x0c),
  };
}
