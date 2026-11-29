/**
 * Windows reports each printer's state as PRINTER_INFO_2.Status flags, which
 * Electron passes through as `PrinterInfo.status`. A job sent to a printer in
 * one of these states waits in the Windows queue instead of printing, so the
 * cashier is told why the ticket has not come out.
 *
 * https://learn.microsoft.com/windows/win32/printdocs/printer-info-2
 */
const PROBLEMS: ReadonlyArray<[flag: number, message: string]> = [
  [0x0000_0080, 'is offline'],
  [0x0000_1000, 'is not available'],
  [0x0000_0001, 'is paused in Windows'],
  [0x0000_0010, 'is out of paper'],
  [0x0000_0008, 'has a paper jam'],
  [0x0000_0040, 'has a paper problem'],
  [0x0040_0000, 'has its cover open'],
  [0x0010_0000, 'needs attention'],
  [0x0000_0002, 'reports an error'],
];

/** A short problem description, or null when the printer looks ready. */
export function printerProblem(status: number | null | undefined): string | null {
  if (typeof status !== 'number' || !Number.isFinite(status) || status <= 0) return null;
  const found = PROBLEMS.filter(([flag]) => (status & flag) !== 0).map(([, message]) => message);
  return found.length > 0 ? found.join(', ') : null;
}
