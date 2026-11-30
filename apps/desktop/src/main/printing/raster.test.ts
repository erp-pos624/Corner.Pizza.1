import { describe, expect, it } from 'vitest';
import { cropToInk, pageHeightMicrons, rasterPlan, toMonochrome } from './raster';

/** A white BGRA bitmap with the given rows painted in `shade`. */
function bitmap(width: number, height: number, inkRows: number[], shade = 0): Buffer {
  const data = Buffer.alloc(width * height * 4, 255);
  for (const y of inkRows) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      data[i] = shade;
      data[i + 1] = shade;
      data[i + 2] = shade;
    }
  }
  return data;
}

describe('rasterPlan', () => {
  it('renders 80mm tickets 576 dots wide and 58mm tickets 384 dots wide (203 dpi)', () => {
    expect(rasterPlan(80)).toMatchObject({ printableMm: 72, dots: 576 });
    expect(rasterPlan(58)).toMatchObject({ printableMm: 48, dots: 384 });
    // 72mm of CSS layout (272px) zoomed to exactly 576 dots.
    expect(rasterPlan(80).zoom * 72 * (96 / 25.4)).toBeCloseTo(576, 6);
  });
});

describe('toMonochrome', () => {
  it('turns anti-aliased grey text into solid black and keeps light greys white', () => {
    const mono = toMonochrome(bitmap(4, 3, [1], 120), 4, 3);
    expect(mono.pixels[1 * 4 * 4]).toBe(0);
    expect(mono.firstInkRow).toBe(1);
    expect(mono.lastInkRow).toBe(1);
    const faint = toMonochrome(bitmap(4, 3, [1], 220), 4, 3);
    expect(faint.firstInkRow).toBe(-1);
  });

  it('treats transparent pixels as paper', () => {
    const data = bitmap(2, 1, [0], 0);
    data[3] = 0;
    data[7] = 0;
    expect(toMonochrome(data, 2, 1).firstInkRow).toBe(-1);
  });
});

describe('cropToInk', () => {
  it('removes the blank rows above the first line and keeps a little paper below the last', () => {
    const mono = toMonochrome(bitmap(2, 100, [40, 50]), 2, 100);
    const cropped = cropToInk(mono, 0, 8)!;
    expect(cropped.height).toBe(50 - 40 + 1 + 8);
    expect(cropped.pixels[0]).toBe(0); // the very first row printed is ink
  });

  it('pads with white when the ink reaches the bottom edge', () => {
    const mono = toMonochrome(bitmap(2, 10, [9]), 2, 10);
    const cropped = cropToInk(mono, 0, 4)!;
    expect(cropped.height).toBe(5);
    expect(cropped.pixels[cropped.pixels.length - 1]).toBe(255);
  });

  it('refuses a blank ticket so a white slip is never printed', () => {
    expect(cropToInk(toMonochrome(bitmap(3, 3, []), 3, 3))).toBeNull();
  });
});

describe('pageHeightMicrons', () => {
  it('sizes the page to the bitmap at the printable width', () => {
    // 576 x 1152 dots at 72mm wide is 144mm tall.
    expect(pageHeightMicrons(576, 1152, 72)).toBe(144_500);
    expect(pageHeightMicrons(576, 10, 72)).toBe(10_000);
  });
});
