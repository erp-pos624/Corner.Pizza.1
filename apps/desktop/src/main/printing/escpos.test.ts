import { describe, expect, it } from 'vitest';
import { BAND_ROWS, encodeTicket, packBits, parseRealtimeStatus } from './escpos';

/** A BGRA bitmap where `black(x, y)` decides each pixel. */
function bitmap(width: number, height: number, black: (x: number, y: number) => boolean) {
  const pixels = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (black(x, y)) pixels.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
    }
  }
  return { pixels, width, height };
}

describe('packBits', () => {
  it('packs 8 dots per byte, most significant bit first, black = 1', () => {
    const packed = packBits(bitmap(10, 2, (x, y) => (y === 0 ? x === 0 || x === 9 : x === 7)));
    expect(packed.bytesPerRow).toBe(2);
    expect([...packed.data]).toEqual([0b1000_0000, 0b0100_0000, 0b0000_0001, 0b0000_0000]);
  });
});

describe('encodeTicket', () => {
  it('resets, sends the image as GS v 0 raster, then feeds to the cutter and cuts', () => {
    const packed = packBits(bitmap(576, 3, () => true));
    const bytes = encodeTicket(packed);
    expect([...bytes.subarray(0, 2)]).toEqual([0x1b, 0x40]);
    // GS v 0 m xL xH yL yH: 72 bytes per row (576 dots), 3 rows.
    expect([...bytes.subarray(2, 10)]).toEqual([0x1d, 0x76, 0x30, 0x00, 72, 0, 3, 0]);
    expect(bytes.subarray(10, 10 + 72 * 3).every((byte) => byte === 0xff)).toBe(true);
    expect([...bytes.subarray(-4)]).toEqual([0x1d, 0x56, 0x42, 0x00]);
    expect(bytes.length).toBe(2 + 8 + 72 * 3 + 4);
  });

  it('splits tall tickets into bands the printer can buffer', () => {
    const rows = BAND_ROWS * 2 + 10;
    const bytes = encodeTicket(packBits(bitmap(384, rows, () => false)));
    const headers: number[] = [];
    for (let i = 0; i < bytes.length - 3; i += 1) {
      if (bytes[i] === 0x1d && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x30) {
        headers.push(bytes[i + 6]! | (bytes[i + 7]! << 8));
        i += 7 + 48 * (bytes[i + 6]! | (bytes[i + 7]! << 8));
      }
    }
    expect(headers).toEqual([BAND_ROWS, BAND_ROWS, 10]);
  });

  it('repeats the whole ticket, cut included, for each copy', () => {
    const one = encodeTicket(packBits(bitmap(8, 1, () => true)));
    const two = encodeTicket(packBits(bitmap(8, 1, () => true)), 2);
    expect(two.equals(Buffer.concat([one, one]))).toBe(true);
  });
});

describe('parseRealtimeStatus', () => {
  it('reads offline, cover open and paper out from the DLE EOT answers', () => {
    expect(parseRealtimeStatus({ printer: 0x16, offlineCause: 0x12, paper: 0x12 })).toEqual({
      offline: false,
      coverOpen: false,
      error: false,
      paperOut: false,
      paperNearEnd: false,
    });
    expect(parseRealtimeStatus({ printer: 0x1e, offlineCause: 0x16, paper: 0x72 })).toMatchObject({
      offline: true,
      coverOpen: true,
      paperOut: true,
    });
    expect(parseRealtimeStatus({ printer: null, offlineCause: null, paper: null }).offline).toBe(
      false,
    );
  });
});
