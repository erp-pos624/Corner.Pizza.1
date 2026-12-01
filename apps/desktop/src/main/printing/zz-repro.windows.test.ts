/**
 * Reproduction on a real Windows spooler (v0.2.4 code, unchanged): one shared
 * print agent, three printers, one printer whose port accepts data slowly
 * while Windows prints directly to it (no spooling).
 */
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createSpoolerAgent } from './spooler-agent';
import { createWindowsPrinter } from './windows-printer';

const ps = (command: string): string =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' });

const received: Record<string, { bytes: number; firstAt: number; lastAt: number }> = {};
const t0 = Date.now();
function collector(name: string, port: number, bytesPerSecond: number | null): Promise<Server> {
  const server = createServer((socket) => {
    received[name] ??= { bytes: 0, firstAt: 0, lastAt: 0 };
    if (bytesPerSecond !== null) {
      // A slow printer: read a little, pause, read a little...
      socket.pause();
      const timer = setInterval(() => {
        socket.resume();
        setTimeout(() => socket.pause(), 50);
      }, 1000);
      socket.on('close', () => clearInterval(timer));
    }
    socket.on('data', (chunk: Buffer) => {
      const entry = received[name]!;
      if (!entry.firstAt) entry.firstAt = Date.now() - t0;
      entry.bytes += chunk.length;
      entry.lastAt = Date.now() - t0;
    });
    socket.on('error', () => undefined);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

describe.runIf(process.platform === 'win32' && process.env.CI)('repro: shared agent, one slow direct printer', () => {
  const servers: Server[] = [];
  afterAll(() => servers.forEach((server) => server.close()));

  it('shows what the till sees', { timeout: 300_000 }, async () => {
    servers.push(await collector('Kitchen', 9301, 2000));
    servers.push(await collector('Pizza Line', 9302, null));
    servers.push(await collector('Cashier', 9303, null));
    console.log(ps(`Get-CimInstance Win32_Printer | Where-Object { $_.Name -in 'Kitchen','Pizza Line','Cashier' } | Format-Table Name, PortName, Direct, Queued -AutoSize | Out-String`));

    const scriptDir = join(tmpdir(), 'repro-agent');
    const printer = createWindowsPrinter({
      printAgent: createSpoolerAgent({ scriptDir }),
      statusAgent: createSpoolerAgent({ scriptDir }),
    });
    // Warm up the agents (as after the first order).
    await printer.check('Cashier');
    const ticket = (rows: number) => {
      const header = Buffer.from([0x1b, 0x40, 0x1d, 0x76, 0x30, 0x00, 72, 0, rows & 0xff, rows >> 8]);
      return Buffer.concat([header, Buffer.alloc(72 * rows, 0x55), Buffer.from([0x1d, 0x56, 0x42, 0x00])]);
    };
    const started = Date.now();
    const results = await Promise.all(
      [
        ['Kitchen', ticket(1200)],
        ['Pizza Line', ticket(400)],
        ['Cashier', ticket(1200)],
      ].map(async ([name, data]) => {
        try {
          const warning = await printer.send(name as string, 'Corner POS ticket', data as Buffer, new AbortController().signal);
          return `${name}: ok after ${Date.now() - started} ms${warning ? ` (warning: ${warning})` : ''}`;
        } catch (error) {
          return `${name}: FAILED after ${Date.now() - started} ms: ${error instanceof Error ? error.message : String(error)}`;
        }
      }),
    );
    console.log(['RESULTS', ...results].join('\n'));
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    console.log('RECEIVED (ms since start of test)', JSON.stringify(received, null, 1));
    console.log(ps(`Get-PrintJob -PrinterName 'Kitchen' -ErrorAction SilentlyContinue | Format-Table -AutoSize | Out-String`));
    expect(results).toHaveLength(3);
  });
});
