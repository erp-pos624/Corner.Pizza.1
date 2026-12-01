/**
 * Runs only on Windows (the "Printing (Windows)" CI workflow), against a real
 * print spooler: a printer named $CORNER_TEST_PRINTER using the "Generic /
 * Text Only" driver on a local port that writes to the file
 * $CORNER_TEST_PRINTER_OUTPUT. It proves the bytes reach the port unchanged
 * and that Windows' answers are read correctly.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { encodeTicket, packBits } from './escpos';
import {
  SpoolerError,
  createAgentPool,
  createSpoolerAgent,
  describePrinter,
  printsDirectly,
} from './spooler-agent';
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
  const log = (event: string, data: Record<string, unknown>) =>
    console.log(`[agent] ${event} ${JSON.stringify(data)}`);
  const printAgent = createSpoolerAgent({ scriptDir, label: 'print', log });
  const statusAgent = createSpoolerAgent({ scriptDir, label: 'status', log });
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

      const printer = createWindowsPrinter({ agentFor: () => printAgent, statusAgent });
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
    expect(state.spoolerStatus).toBe(0);
    expect(typeof state.attributes).toBe('number');
    expect(state.printProcessor).toBeTruthy();
    const check = await createWindowsPrinter({ agentFor: () => printAgent, statusAgent }).check(
      PRINTER,
    );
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
          agentFor: () => printAgent,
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

/**
 * The failure the client hit with 0.2.4 (one shared agent): an order for
 * three printers while one of them is switched off and Windows prints to it
 * directly (no spooling). WritePrinter then waits for that printer, and
 * every ticket queued behind it in the same agent failed with "did not answer
 * in time". With one agent per printer the other two print at once.
 */
describe.runIf(process.platform === 'win32' && Boolean(process.env.CI))(
  'three printers, one switched off and printed to directly',
  () => {
    const scriptDir = join(tmpdir(), 'corner-print-agent-pool-test');
    const events: string[] = [];
    const log = (event: string, data: Record<string, unknown>) => {
      const line = `[agent] ${event} ${JSON.stringify(data)}`;
      events.push(line);
      console.log(line);
    };
    const make = (label: string) => createSpoolerAgent({ scriptDir, label, log });
    const pool = createAgentPool(make);
    const statusAgent = make('status');
    const received: Record<string, Buffer[]> = { 'Pool Pizza': [], 'Pool Cashier': [] };
    const servers: Server[] = [];
    afterAll(() => {
      pool.stopAll();
      statusAgent.stop();
      servers.forEach((server) => server.close());
    });

    it(
      'the other printers print at once; the switched-off one is reported',
      { timeout: 180_000 },
      async () => {
        // Pizza and Cashier: printers that take data; Kitchen: nothing listening (switched off).
        for (const [name, port] of [
          ['Pool Pizza', 9402],
          ['Pool Cashier', 9403],
        ] as const) {
          const server = createServer((socket) => {
            const chunks: Buffer[] = [];
            socket.on('data', (chunk: Buffer) => chunks.push(chunk));
            socket.on('end', () => received[name]!.push(Buffer.concat(chunks)));
            socket.on('error', () => undefined);
          });
          await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
          servers.push(server);
        }
        powershell(`
        $ErrorActionPreference = 'Stop'
        foreach ($p in @(@('Pool Kitchen', 9401), @('Pool Pizza', 9402), @('Pool Cashier', 9403))) {
          $port = "127.0.0.1_$($p[1])"
          if (-not (Get-PrinterPort -Name $port -ErrorAction SilentlyContinue)) { Add-PrinterPort -Name $port -PrinterHostAddress '127.0.0.1' -PortNumber $p[1] }
          if (-not (Get-Printer -Name $p[0] -ErrorAction SilentlyContinue)) { Add-Printer -Name $p[0] -DriverName 'Generic / Text Only' -PortName $port }
        }
        rundll32 printui.dll,PrintUIEntry /Xs /n "Pool Kitchen" attributes +direct
        Start-Sleep -Seconds 2
      `);

        // As at app start: agents warm before the first order.
        const warmStart = Date.now();
        pool.prewarm(3);
        await statusAgent.warm();
        await Promise.all(
          ['Pool Kitchen', 'Pool Pizza', 'Pool Cashier'].map((name) =>
            pool.forPrinter(name).warm(),
          ),
        );
        console.log(`agents ready ${Date.now() - warmStart} ms after start`);

        const kitchenState = await statusAgent.printer('Pool Kitchen');
        expect(printsDirectly(kitchenState)).toBe(true);
        const check = await createWindowsPrinter({
          agentFor: (name) => pool.forPrinter(name),
          statusAgent,
        }).check('Pool Kitchen');
        expect(check.details.some((line) => line.includes('Print directly to the printer'))).toBe(
          true,
        );

        const printer = createWindowsPrinter({
          agentFor: (name) => pool.forPrinter(name),
          statusAgent,
        });
        const data = sampleTicket();
        const started = Date.now();
        const outcome = async (name: string) => {
          try {
            const warning = await printer.send(
              name,
              'Corner POS ticket',
              data,
              new AbortController().signal,
            );
            return { name, ok: true, warning, ms: Date.now() - started };
          } catch (error) {
            return {
              name,
              ok: false,
              warning: error instanceof Error ? error.message : String(error),
              ms: Date.now() - started,
            };
          }
        };
        // Kitchen first, as in the client's order: in 0.2.4 everything queued behind it.
        const results = await Promise.all(
          ['Pool Kitchen', 'Pool Pizza', 'Pool Cashier'].map(outcome),
        );
        console.log('RESULTS', JSON.stringify(results, null, 1));
        const byName = Object.fromEntries(results.map((result) => [result.name, result]));
        for (const name of ['Pool Pizza', 'Pool Cashier']) {
          expect(byName[name]!.ok).toBe(true);
          expect(byName[name]!.warning).toBeNull();
          expect(byName[name]!.ms).toBeLessThan(15_000);
          expect(await waitFor(() => received[name]!.length === 1, 20_000)).toBe(true);
          expect(received[name]![0]!.equals(data)).toBe(true);
        }
        // The switched-off printer: a clear warning (Windows has the job) or error, never a silent hang.
        const kitchen = byName['Pool Kitchen']!;
        expect(kitchen.ms).toBeLessThan(40_000);
        expect(kitchen.warning).toMatch(/Pool Kitchen/u);
        console.log(
          `Kitchen: ${kitchen.ok ? 'warning' : 'error'} after ${kitchen.ms} ms: ${kitchen.warning}`,
        );
        expect(
          events.some((line) => line.includes('[agent] request') && line.includes('Pool Kitchen')),
        ).toBe(true);
        powershell(
          `Get-PrintJob -PrinterName 'Pool Kitchen' -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction SilentlyContinue`,
        );
      },
    );
  },
);
