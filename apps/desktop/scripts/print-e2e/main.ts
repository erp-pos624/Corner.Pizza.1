/**
 * Three-printer end-to-end check on a real Windows print spooler.
 *
 * Input: the tickets the till produced for real order flows (POS orders and
 * website orders, client's live Printers & receipts setup), recorded by
 * packages/ui/src/test/print-flows.test.tsx (PRINT_E2E_OUT).
 *
 * Three Windows printers named exactly like the client's ("Cashier",
 * "Pizza Line", "Kitchen") print to Standard TCP/IP RAW ports on 127.0.0.1;
 * this script listens on those ports like three thermal printers and keeps
 * every job. The tickets go through the desktop app's own print IPC handlers
 * (registerPrintingIpc: print manager, renderer, ESC/POS encoder, Windows
 * print agent), each order's tickets all at once, as on the till.
 *
 * Then: paused, unreachable (offline) and missing printers on the spooler,
 * and a network printer that reports no paper. Writes report.json and a PNG
 * of every ticket each printer received; exits 1 if any check fails.
 */
import { app, nativeImage } from 'electron';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrintResult, PrinterCheckResult, TicketPrintJob } from '@posshope/shared';
import { encodeTicket, packBits } from '../../src/main/printing/escpos';
import { registerPrintingIpc } from '../../src/main/printing/index';
import { renderTicket } from '../../src/main/printing/renderer';

const JOBS = process.env.PRINT_E2E_JOBS ?? '';
const OUT = process.env.PRINT_E2E_OUT ?? join(process.cwd(), 'out', 'print-e2e');
export const PRINTERS: Record<string, number> = {
  Cashier: 9101,
  'Pizza Line': 9102,
  Kitchen: 9103,
};

interface RecordedJob {
  scenario: string;
  order: string;
  printer: string;
  job: TicketPrintJob;
}

app.on('window-all-closed', () => undefined);

// ---------------------------------------------------------------------------
// Three pretend thermal printers behind the Windows TCP/IP ports.

class Collector {
  jobs: Buffer[] = [];
  private server: Server | null = null;
  constructor(readonly port: number) {}
  start(): Promise<void> {
    this.server = createServer((socket: Socket) => {
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => {
        const data = Buffer.concat(chunks);
        if (data.length > 0) this.jobs.push(data);
      });
      socket.on('error', () => undefined);
    });
    return new Promise((resolve) => this.server!.listen(this.port, '127.0.0.1', () => resolve()));
  }
  stop(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
  take(): Buffer[] {
    return this.jobs.splice(0);
  }
}

/** A LAN thermal printer on 9200 that answers status questions: paper out. */
function paperOutPrinter(): Promise<Server> {
  const server = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      for (let i = 0; i + 2 < chunk.length; i += 1) {
        if (chunk[i] === 0x10 && chunk[i + 1] === 0x04) {
          const n = chunk[i + 2];
          socket.write(Buffer.from([n === 4 ? 0x72 : n === 2 ? 0x32 : 0x1a]));
        }
      }
    });
    socket.on('error', () => undefined);
  });
  return new Promise((resolve) => server.listen(9200, '127.0.0.1', () => resolve(server)));
}

// ---------------------------------------------------------------------------
// Reading what a printer received.

interface Decoded {
  ok: boolean;
  problems: string[];
  width: number;
  height: number;
  rows: Uint8Array[]; // one byte per dot, 1 = black
}

function decode(data: Buffer): Decoded {
  const problems: string[] = [];
  if (data[0] !== 0x1b || data[1] !== 0x40)
    problems.push('does not start with ESC @ (printer reset)');
  const tail = [...data.subarray(data.length - 4)];
  if (tail.join(',') !== [0x1d, 0x56, 0x42, 0x00].join(','))
    problems.push(`does not end with feed-and-cut (GS V 66 0), ends with ${tail.join(',')}`);
  let i = 2;
  let width = 0;
  const rows: Uint8Array[] = [];
  while (i + 8 <= data.length && data[i] === 0x1d && data[i + 1] === 0x76 && data[i + 2] === 0x30) {
    const bytesPerRow = data[i + 4]! + 256 * data[i + 5]!;
    const height = data[i + 6]! + 256 * data[i + 7]!;
    width = bytesPerRow * 8;
    let p = i + 8;
    for (let y = 0; y < height; y += 1) {
      const row = new Uint8Array(width);
      for (let x = 0; x < width; x += 1) row[x] = (data[p + (x >> 3)]! >> (7 - (x & 7))) & 1;
      rows.push(row);
      p += bytesPerRow;
    }
    i = p;
  }
  if (width !== 576) problems.push(`raster is ${width} dots wide, expected 576 (80 mm paper)`);
  if (i !== data.length - 4) problems.push('unexpected bytes after the raster data');
  return { ok: problems.length === 0, problems, width, height: rows.length, rows };
}

function inkBox(decoded: Decoded) {
  let top = -1;
  let bottom = -1;
  let left = decoded.width;
  let right = -1;
  decoded.rows.forEach((row, y) => {
    const first = row.indexOf(1);
    if (first < 0) return;
    if (top < 0) top = y;
    bottom = y;
    left = Math.min(left, first);
    right = Math.max(right, row.lastIndexOf(1));
  });
  return { top, bottom, left, right };
}

function savePng(decoded: Decoded, file: string): void {
  const pixels = Buffer.alloc(decoded.width * decoded.height * 4, 255);
  decoded.rows.forEach((row, y) =>
    row.forEach((dot, x) => {
      if (dot) pixels.fill(0, (y * decoded.width + x) * 4, (y * decoded.width + x) * 4 + 3);
    }),
  );
  writeFileSync(
    file,
    nativeImage.createFromBitmap(pixels, { width: decoded.width, height: decoded.height }).toPNG(),
  );
}

// ---------------------------------------------------------------------------

const powershell = (command: string): string =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    timeout: 60_000,
  });

async function waitFor(check: () => boolean, ms = 30_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return check();
}

void app.whenReady().then(async () => {
  mkdirSync(OUT, { recursive: true });
  const report: Record<string, unknown> = {};
  const failures: string[] = [];
  const check = (condition: boolean, message: string): void => {
    if (!condition) failures.push(message);
    console.log(`${condition ? 'PASS' : 'FAIL'}  ${message}`);
  };

  // The desktop app's own print IPC handlers.
  const dataDir = mkdtempSync(join(tmpdir(), 'corner-e2e-'));
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const fakeIpc = { handle: (channel: string, handler: never) => handlers.set(channel, handler) };
  registerPrintingIpc(
    fakeIpc as never,
    {
      appPrint: 'app:print',
      printersList: 'printers:list',
      printersPrintTicket: 'printers:print-ticket',
      printersCheck: 'printers:check',
      printersRecentJobs: 'printers:recent-jobs',
    },
    dataDir,
  );
  const print = (job: TicketPrintJob) =>
    handlers.get('printers:print-ticket')!({}, job) as Promise<PrintResult>;
  const checkPrinters = (names: string[]) =>
    handlers.get('printers:check')!(
      {},
      names.map((deviceName) => ({ kind: 'windows', deviceName })),
    ) as Promise<PrinterCheckResult[]>;

  const collectors = new Map(
    Object.entries(PRINTERS).map(([name, port]) => [name, new Collector(port)]),
  );
  await Promise.all([...collectors.values()].map((collector) => collector.start()));

  try {
    // ---------------------------------------------------------------- flows
    const recorded = JSON.parse(readFileSync(JOBS, 'utf8')) as RecordedJob[];
    const scenarios = [...new Set(recorded.map((entry) => entry.scenario))];
    const flowReport: unknown[] = [];
    for (const scenario of scenarios) {
      const jobs = recorded.filter((entry) => entry.scenario === scenario);
      const started = Date.now();
      // Every ticket of the scenario at once (an order's tickets, or several website orders).
      const results = await Promise.all(jobs.map((entry) => print(entry.job)));
      const elapsed = Date.now() - started;
      results.forEach((result, index) => {
        const { order, printer } = jobs[index]!;
        check(
          result.ok && !result.warning,
          `${scenario}: order ${order} → "${printer}" accepted cleanly${result.ok ? (result.warning ? ` (warning: ${result.warning})` : '') : ` (${result.error})`}`,
        );
      });
      const expected = new Map<string, RecordedJob[]>();
      for (const entry of jobs)
        expected.set(entry.printer, [...(expected.get(entry.printer) ?? []), entry]);
      for (const [name, collector] of collectors) {
        const want = expected.get(name)?.length ?? 0;
        await waitFor(() => collector.jobs.length >= want, 20_000);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const got = collector.take();
        check(
          got.length === want,
          `${scenario}: "${name}" received ${got.length} ticket(s), expected ${want}`,
        );
        // Each received ticket must be exactly one of the tickets meant for this printer.
        const references = await Promise.all(
          (expected.get(name) ?? []).map(async (entry) => ({
            entry,
            bytes: encodeTicket(
              packBits(
                await renderTicket(
                  entry.job.html,
                  entry.job.paperWidthMm,
                  new AbortController().signal,
                ),
              ),
              entry.job.copies ?? 1,
            ),
          })),
        );
        for (const bytes of got) {
          const decoded = decode(bytes);
          const match = references.findIndex((reference) => reference.bytes.equals(bytes));
          const entry = match >= 0 ? references[match]!.entry : null;
          if (match >= 0) references.splice(match, 1);
          const label = `${scenario}: "${name}" order ${entry?.order ?? '?'}`;
          check(
            decoded.ok,
            `${label}: valid ESC/POS raster (${decoded.problems.join('; ') || 'ok'})`,
          );
          check(
            entry !== null,
            `${label}: identical to its ticket rendered alone (whole ticket, right printer)`,
          );
          const box = inkBox(decoded);
          check(
            box.top === 0,
            `${label}: no blank paper above the first line (first ink row ${box.top})`,
          );
          check(
            decoded.height - 1 - box.bottom === 8,
            `${label}: 1 mm below the last line, then feed and cut (${decoded.height - 1 - box.bottom} blank rows)`,
          );
          check(
            box.right >= 520 && box.left <= 40,
            `${label}: uses the full 72 mm print width, not shrunk (ink from dot ${box.left} to ${box.right} of 576)`,
          );
          savePng(
            decoded,
            join(OUT, `${scenario}-${entry?.order ?? 'unknown'}-${name.replace(/\W+/gu, '_')}.png`),
          );
          flowReport.push({
            scenario,
            order: entry?.order ?? null,
            printer: name,
            heightDots: decoded.height,
            heightMm: decoded.height / 8,
            ink: box,
          });
        }
      }
      console.log(`      ${scenario}: ${jobs.length} ticket(s) printed in ${elapsed} ms`);
    }
    report.flows = flowReport;

    const dineIn = recorded.filter((entry) => entry.scenario === 'pos-dine-in');
    const failureReport: Record<string, unknown> = {};

    // --------------------------------------------------------------- paused
    powershell(
      `Get-CimInstance Win32_Printer -Filter "Name='Kitchen'" | Invoke-CimMethod -MethodName Pause | Out-Null`,
    );
    {
      const results = await Promise.all(dineIn.map((entry) => print(entry.job)));
      const byPrinter = Object.fromEntries(dineIn.map((entry, i) => [entry.printer, results[i]!]));
      const checks = await checkPrinters(['Kitchen']);
      failureReport.paused = { results: byPrinter, check: checks[0] };
      check(
        byPrinter.Cashier!.ok && !byPrinter.Cashier!.warning,
        'paused Kitchen: Cashier still prints cleanly',
      );
      check(
        byPrinter['Pizza Line']!.ok && !byPrinter['Pizza Line']!.warning,
        'paused Kitchen: Pizza Line still prints cleanly',
      );
      const kitchen = byPrinter.Kitchen!;
      check(
        kitchen.ok && /Windows print queue \(paused\)/u.test(kitchen.warning ?? ''),
        `paused Kitchen: the till is told the ticket is waiting because the printer is paused ("${kitchen.ok ? kitchen.warning : kitchen.error}")`,
      );
      check(
        checks[0]!.state !== 'ready' &&
          /paused/iu.test(`${checks[0]!.summary} ${checks[0]!.details.join(' ')}`),
        `paused Kitchen: Check printers says paused ("${checks[0]!.summary}")`,
      );
      powershell(
        `Get-CimInstance Win32_Printer -Filter "Name='Kitchen'" | Invoke-CimMethod -MethodName Resume | Out-Null`,
      );
      const kitchenCollector = collectors.get('Kitchen')!;
      check(
        await waitFor(() => kitchenCollector.jobs.length >= 1, 30_000),
        'paused Kitchen: the held ticket prints once resumed',
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      check(
        kitchenCollector.take().length === 1,
        'paused Kitchen: printed exactly once after resume',
      );
      collectors.get('Cashier')!.take();
      collectors.get('Pizza Line')!.take();
    }

    // -------------------------------------------- offline (printer unreachable)
    await collectors.get('Kitchen')!.stop();
    {
      const results = await Promise.all(dineIn.map((entry) => print(entry.job)));
      const byPrinter = Object.fromEntries(dineIn.map((entry, i) => [entry.printer, results[i]!]));
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const checks = await checkPrinters(['Kitchen']);
      failureReport.offline = { results: byPrinter, check: checks[0] };
      check(
        byPrinter.Cashier!.ok && !byPrinter.Cashier!.warning,
        'unreachable Kitchen: Cashier still prints cleanly',
      );
      check(
        byPrinter['Pizza Line']!.ok && !byPrinter['Pizza Line']!.warning,
        'unreachable Kitchen: Pizza Line still prints cleanly',
      );
      const kitchen = byPrinter.Kitchen!;
      check(
        kitchen.ok && /Windows print queue/u.test(kitchen.warning ?? ''),
        `unreachable Kitchen: the till is told the ticket is stuck in the Windows queue ("${kitchen.ok ? kitchen.warning : kitchen.error}")`,
      );
      check(
        checks[0]!.state !== 'ready',
        `unreachable Kitchen: Check printers flags it ("${checks[0]!.summary}" — ${checks[0]!.details.join(' | ')})`,
      );
      powershell(`Get-PrintJob -PrinterName 'Kitchen' | Remove-PrintJob`);
      collectors.get('Cashier')!.take();
      collectors.get('Pizza Line')!.take();
    }
    await collectors.get('Kitchen')!.start();

    // ----------------- switched off while Windows prints to it directly
    // The 0.2.4 failure: every ticket of the order failed with "The Windows
    // print agent did not answer in time". "Kitchen Direct" (set up by the
    // workflow) is printed to directly and nothing listens on its port.
    {
      const order = dineIn.map((entry) =>
        entry.printer === 'Kitchen'
          ? {
              ...entry,
              printer: 'Kitchen Direct',
              job: {
                ...entry.job,
                target: { kind: 'windows' as const, deviceName: 'Kitchen Direct' },
              },
            }
          : entry,
      );
      const started = Date.now();
      const timed = await Promise.all(
        order.map(async (entry) => {
          const result = await print(entry.job);
          return { printer: entry.printer, result, ms: Date.now() - started };
        }),
      );
      const byPrinter = Object.fromEntries(timed.map((entry) => [entry.printer, entry]));
      const checks = await checkPrinters(['Kitchen Direct']);
      failureReport.directOff = { results: byPrinter, check: checks[0] };
      for (const name of ['Cashier', 'Pizza Line']) {
        const entry = byPrinter[name]!;
        check(
          entry.result.ok && !entry.result.warning && entry.ms < 15_000,
          `switched-off printer printed to directly: ${name} still prints cleanly and at once (${entry.ms} ms)`,
        );
      }
      const kitchen = byPrinter['Kitchen Direct']!;
      const words = kitchen.result.ok ? kitchen.result.warning : kitchen.result.error;
      check(
        kitchen.ms < 40_000 && /"Kitchen Direct"/u.test(words ?? ''),
        `switched-off printer printed to directly: the till is told, for that printer only, after ${kitchen.ms} ms ("${words}")`,
      );
      check(
        checks[0]!.details.some((line) => line.includes('Print directly to the printer')),
        'switched-off printer printed to directly: Check printers points out direct printing',
      );
      await waitFor(
        () =>
          collectors.get('Cashier')!.jobs.length >= 1 &&
          collectors.get('Pizza Line')!.jobs.length >= 1,
        20_000,
      );
      collectors.get('Cashier')!.take();
      collectors.get('Pizza Line')!.take();
    }

    // -------------------------------------------------------------- missing
    powershell(`Remove-Printer -Name 'Pizza Line'`);
    {
      const results = await Promise.all(dineIn.map((entry) => print(entry.job)));
      const byPrinter = Object.fromEntries(dineIn.map((entry, i) => [entry.printer, results[i]!]));
      const checks = await checkPrinters(['Pizza Line']);
      failureReport.missing = { results: byPrinter, check: checks[0] };
      const pizza = byPrinter['Pizza Line']!;
      check(
        !pizza.ok && pizza.code === 'NOT_INSTALLED',
        `missing Pizza Line: reported as not installed ("${pizza.ok ? 'printed?' : pizza.error}")`,
      );
      check(
        byPrinter.Cashier!.ok && byPrinter.Kitchen!.ok,
        'missing Pizza Line: Cashier and Kitchen still print',
      );
      check(
        checks[0]!.summary === 'Not installed on this computer',
        `missing Pizza Line: Check printers says "${checks[0]!.summary}"`,
      );
      await waitFor(
        () =>
          collectors.get('Kitchen')!.jobs.length >= 1 &&
          collectors.get('Cashier')!.jobs.length >= 1,
        20_000,
      );
      collectors.get('Cashier')!.take();
      collectors.get('Kitchen')!.take();
    }

    // ------------------------------------------- network printer out of paper
    const lan = await paperOutPrinter();
    {
      const result = await print({
        ...dineIn[0]!.job,
        target: { kind: 'network', host: '127.0.0.1', port: 9200 },
      });
      const checks = (await handlers.get('printers:check')!({}, [
        { kind: 'network', host: '127.0.0.1', port: 9200 },
      ])) as PrinterCheckResult[];
      failureReport.paperOut = { result, check: checks[0] };
      check(
        result.ok && /paper/iu.test(result.warning ?? ''),
        `out of paper (LAN printer): the till is warned ("${result.ok ? result.warning : result.error}")`,
      );
      check(
        checks[0]!.state !== 'ready' && /paper/iu.test(checks[0]!.summary),
        `out of paper (LAN printer): Check printers says "${checks[0]!.summary}"`,
      );
    }
    await new Promise((resolve) => lan.close(() => resolve(undefined)));
    report.failures = failureReport;
  } catch (error) {
    failures.push(`harness error: ${error instanceof Error ? error.stack : String(error)}`);
    console.log(String(error));
  }

  // The app's own logs (print log and print agent log) go with the report.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  if (existsSync(join(dataDir, 'logs')))
    cpSync(join(dataDir, 'logs'), join(OUT, 'logs'), { recursive: true });
  report.failedChecks = failures;
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(
    `\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`,
  );
  for (const failure of failures) console.log(`  - ${failure}`);
  await Promise.all([...collectors.values()].map((collector) => collector.stop()));
  app.exit(failures.length === 0 ? 0 : 1);
});
