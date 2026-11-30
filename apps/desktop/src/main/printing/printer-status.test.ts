import { describe, expect, it } from 'vitest';
import { printerProblem } from './printer-status';

describe('printerProblem', () => {
  it('treats a zero or missing status as ready', () => {
    expect(printerProblem(0)).toBeNull();
    expect(printerProblem(undefined)).toBeNull();
    expect(printerProblem(0x400)).toBeNull(); // printing
  });

  it('names offline, paused and paper problems', () => {
    expect(printerProblem(0x80)).toBe('is offline');
    expect(printerProblem(0x1)).toBe('is paused in Windows');
    expect(printerProblem(0x80 | 0x10)).toBe('is offline, is out of paper');
  });
});
