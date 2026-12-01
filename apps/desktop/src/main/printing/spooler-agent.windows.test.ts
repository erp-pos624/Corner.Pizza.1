/**
 * Runs only on Windows (the "Printing (Windows)" CI workflow), against a real
 * print spooler: a printer named $CORNER_TEST_PRINTER using the "Generic /
 * Text Only" driver on a local port that writes to the file
 * $CORNER_TEST_PRINTER_OUTPUT. It proves the bytes reach the port unchanged
 * and that Windows' answers are read correctly.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { encodeTicket, packBits } from './escpos';
import { SpoolerError, createSpoolerAgent, describePrinter } from './spooler-agent';
import { createWindowsPrinter } from './windows-printer';

const PRINTER = process.env.CORNER_TEST_PRINTER ?? '';
const OUTPUT = process.env.CORNER_TEST_PRINTER_OUTPUT ?? '';
const enabled = process.platform === 'win32' && PRINTER !== '' && OUTPUT !== '';

const powershell = (command: string): string =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
  });

const waitFor = async (check: () => boolean, ms = 20_000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return check();
};

/** A small real ticket: a black bar 576 dots wide and 40 rows high. */
function sampleTicket(): Buffer {
  const width = 576;
  const height = 40;
  const pixels = Buffer.alloc(width * height * 4, 0xff); // BGRA, white
  for (let y = 10; y < 30; y += 1) pixels.fill(0x00, (y * width + 40) * 4, (y * width + 536) * 4);
  return encodeTicket(packBits({ width, height, pixels }), 1);
}

// On a Windows CI runner the test printer must exist: never pass by skipping.
it.runIf(process.platform === 'win32' && Boolean(process.env.CI))(
  'has a test printer configured',
  () => {
    expect(enabled).toBe(true);
  },
);

describe.runIf(enabled)('Windows print agent on a real spooler', () => {
  const scriptDir = join(tmpdir(), 'corner-print-agent-test');
  const printAgent = createSpoolerAgent({ scriptDir });
  const statusAgent = createSpoolerAgent({ scriptDir });
  afterAll(() => {
    printAgent.stop();
    statusAgent.stop();
  });

  it('sends ESC/POS bytes to the port unchanged', { timeout: 90_000 }, async () => {
    if (existsSync(OUTPUT)) rmSync(OUTPUT);
    const data = sampleTicket();
    const jobId = await printAgent.print(PRINTER, 'Corner POS ticket', data);
    expect(jobId).toBeGreaterThan(0);
    expect(
      await waitFor(() => existsSync(OUTPUT) && readFileSync(OUTPUT).length >= data.length),
    ).toBe(true);
    expect(readFileSync(OUTPUT).equals(data)).toBe(true);
  });

  it(
    'reports a printer that is not installed (Win32 error 1801)',
    { timeout: 60_000 },
    async () => {
      const error = await printAgent
        .print('No Such Printer 123', 'x', Buffer.from([0x1b, 0x40]))
        .catch((e) => e);
      expect(error).toBeInstanceOf(SpoolerError);
      expect((error as SpoolerError).win32).toBe(1801);

      const printer = createWindowsPrinter({ printAgent, statusAgent });
      await expect(
        printer.send('No Such Printer 123', 'x', Buffer.from([0x1b]), new AbortController().signal),
      ).rejects.toMatchObject({
        code: 'NOT_INSTALLED',
      });
      expect(await printer.check('No Such Printer 123')).toMatchObject({
        state: 'error',
        summary: 'Not installed on this computer',
      });
    },
  );

  it('reads the printer, its port and driver', { timeout: 60_000 }, async () => {
    const state = await statusAgent.printer(PRINTER);
    expect(state.exists).toBe(true);
    expect(state.driverName).toBe('Generic / Text Only');
    expect(state.portName?.toLowerCase()).toBe(OUTPUT.toLowerCase());
    expect(state.jobs).toEqual([]);
    const check = await createWindowsPrinter({ printAgent, statusAgent }).check(PRINTER);
    expect(check.state).toBe('ready');
    expect(check.details[0]).toContain('Generic / Text Only');
    expect(check.details).toContain('Windows print queue: empty.');
  });

  it(
    'follows a held ticket in the queue and sees it print once released',
    { timeout: 120_000 },
    async () => {
      if (existsSync(OUTPUT)) rmSync(OUTPUT);
      powershell(
        `Get-CimInstance Win32_Printer -Filter "Name='${PRINTER}'" | Invoke-CimMethod -MethodName Pause | Out-Null`,
      );
      try {
        const printer = createWindowsPrinter({
          printAgent,
          statusAgent,
          watchMs: 3_000,
          pollMs: 250,
        });
        const data = sampleTicket();
        const warning = await printer.send(
          PRINTER,
          'Corner POS ticket',
          data,
          new AbortController().signal,
        );
        expect(warning).toMatch(/Windows print queue/u);
        const queued = await statusAgent.printer(PRINTER);
        expect(queued.jobs.length).toBeGreaterThanOrEqual(1);
        expect(describePrinter(queued)).toContain('paused');
      } finally {
        powershell(
          `Get-CimInstance Win32_Printer -Filter "Name='${PRINTER}'" | Invoke-CimMethod -MethodName Resume | Out-Null`,
        );
      }
      const released = Date.now();
      expect(
        await waitFor(() => existsSync(OUTPUT) && readFileSync(OUTPUT).length > 0, 30_000),
      ).toBe(true);
      console.log(`ticket reached the port ${Date.now() - released} ms after resume`);
      let jobs = (await statusAgent.printer(PRINTER)).jobs;
      for (let i = 0; i < 120 && jobs.length > 0; i += 1) {
        if (i % 8 === 0) console.log('still queued:', JSON.stringify(jobs));
        await new Promise((resolve) => setTimeout(resolve, 250));
        jobs = (await statusAgent.printer(PRINTER)).jobs;
      }
      console.log(`queue empty ${Date.now() - released} ms after resume`);
      expect(jobs).toEqual([]);
    },
  );
});
