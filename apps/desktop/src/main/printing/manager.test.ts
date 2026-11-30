import { describe, expect, it, vi } from 'vitest';
import type { PrintLogEntry, PrinterCheckResult, TicketPrintJob } from '@posshope/shared';
import { ParallelPrintManager, PrintError, type ManagerSteps } from './manager';
import type { PrintLog } from './print-log';

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface FakeBitmap {
  html: string;
  paperWidthMm: number;
}

/** Fake steps that record what reached each printer and how many ran at once. */
function setup(
  options: {
    renderMs?: number;
    sendMs?: number;
    render?: ManagerSteps<FakeBitmap>['render'];
    windowsSend?: ManagerSteps<FakeBitmap>['windows']['send'];
    networkSend?: ManagerSteps<FakeBitmap>['network']['send'];
    timeoutMs?: number;
  } = {},
) {
  const sent: Array<{ printer: string; data: string }> = [];
  const logged: Array<Omit<PrintLogEntry, 'at'>> = [];
  const running = new Map<string, number>();
  const maxPerPrinter = new Map<string, number>();
  let runningAll = 0;
  let maxAll = 0;

  const around = async (printer: string, ms: number) => {
    runningAll += 1;
    maxAll = Math.max(maxAll, runningAll);
    running.set(printer, (running.get(printer) ?? 0) + 1);
    maxPerPrinter.set(printer, Math.max(maxPerPrinter.get(printer) ?? 0, running.get(printer)!));
    await tick(ms);
    running.set(printer, running.get(printer)! - 1);
    runningAll -= 1;
  };

  const log: PrintLog = {
    record: (entry) => logged.push(entry),
    recent: () => [],
  };

  const steps: ManagerSteps<FakeBitmap> = {
    render:
      options.render ??
      (async (html, paperWidthMm) => {
        await tick(options.renderMs ?? 1);
        return { html, paperWidthMm };
      }),
    encode: (bitmap, copies) => Buffer.from(`${bitmap.html}@${bitmap.paperWidthMm}x${copies}`),
    windows: {
      send:
        options.windowsSend ??
        (async (printer, _document, data) => {
          await around(printer, options.sendMs ?? 20);
          sent.push({ printer, data: data.toString() });
          return null;
        }),
      check: async (printer): Promise<PrinterCheckResult> => ({
        target: printer,
        state: 'ready',
        summary: 'Ready',
        details: [],
      }),
    },
    network: {
      send:
        options.networkSend ??
        (async (host, port, data) => {
          await around(`${host}:${port}`, options.sendMs ?? 20);
          sent.push({ printer: `${host}:${port}`, data: data.toString() });
          return null;
        }),
      check: async (host, port): Promise<PrinterCheckResult> => ({
        target: `${host}:${port}`,
        state: 'error',
        summary: 'No answer',
        details: [],
      }),
    },
    log: () => log,
    timeoutMs: options.timeoutMs,
  };

  return {
    manager: new ParallelPrintManager(steps),
    sent,
    logged,
    get maxAll() {
      return maxAll;
    },
    maxFor: (printer: string) => maxPerPrinter.get(printer) ?? 0,
  };
}

const windowsJob = (deviceName: string, html = `<p>${deviceName}</p>`): TicketPrintJob => ({
  target: { kind: 'windows', deviceName },
  html,
  paperWidthMm: 80,
});

describe('ParallelPrintManager', () => {
  it('prints the three stations at the same time', async () => {
    const env = setup({ sendMs: 30 });
    const results = await Promise.all([
      env.manager.printTicket(windowsJob('Cashier')),
      env.manager.printTicket(windowsJob('Pizza Line')),
      env.manager.printTicket(windowsJob('Kitchen')),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(env.maxAll).toBe(3);
    expect(env.sent.map((entry) => entry.printer).sort()).toEqual([
      'Cashier',
      'Kitchen',
      'Pizza Line',
    ]);
  });

  it('prints tickets for one printer one after another, in the order they arrived', async () => {
    const env = setup({ sendMs: 10 });
    await Promise.all([
      env.manager.printTicket(windowsJob('Kitchen', 'first')),
      env.manager.printTicket(windowsJob('kitchen ', 'second')),
      env.manager.printTicket(windowsJob('KITCHEN', 'third')),
    ]);
    expect(
      env.maxFor('Kitchen') + env.maxFor('kitchen') + env.maxFor('KITCHEN'),
    ).toBeLessThanOrEqual(3);
    expect(env.maxAll).toBe(1);
    expect(env.sent.map((entry) => entry.data.split('@')[0])).toEqual(['first', 'second', 'third']);
  });

  it('encodes every copy into one job and keeps copies between 1 and 5', async () => {
    const env = setup();
    await env.manager.printTicket({ ...windowsJob('Cashier', 'x'), copies: 2 });
    await env.manager.printTicket({ ...windowsJob('Cashier', 'y'), copies: 40 });
    await env.manager.printTicket({ ...windowsJob('Cashier', 'z'), copies: 0, paperWidthMm: 58 });
    expect(env.sent.map((entry) => entry.data)).toEqual(['x@80x2', 'y@80x5', 'z@58x1']);
  });

  it('sends network tickets to the printer address', async () => {
    const env = setup();
    const result = await env.manager.printTicket({
      target: { kind: 'network', host: ' 192.168.1.50 ', port: 9100 },
      html: 'kitchen',
      paperWidthMm: 80,
    });
    expect(result).toEqual({ ok: true });
    expect(env.sent).toEqual([{ printer: '192.168.1.50:9100', data: 'kitchen@80x1' }]);
  });

  it('rejects jobs without a printer or a document before queueing them', async () => {
    const env = setup();
    const results = await Promise.all([
      env.manager.printTicket(windowsJob('  ')),
      env.manager.printTicket({
        target: { kind: 'network', host: '', port: 9100 },
        html: 'x',
        paperWidthMm: 80,
      }),
      env.manager.printTicket(windowsJob('Cashier', '')),
      env.manager.printTicket({ html: 'x', paperWidthMm: 80 } as unknown as TicketPrintJob),
    ]);
    expect(results.map((result) => (result.ok ? 'ok' : result.code))).toEqual([
      'INVALID_JOB',
      'INVALID_JOB',
      'INVALID_JOB',
      'INVALID_JOB',
    ]);
    expect(env.sent).toHaveLength(0);
    expect(env.logged).toHaveLength(4);
  });

  it('reports a blank ticket and a missing printer with their codes', async () => {
    const blank = setup({
      render: async () => {
        throw new PrintError('EMPTY_TICKET', 'The ticket came out blank');
      },
    });
    expect(await blank.manager.printTicket(windowsJob('Cashier'))).toMatchObject({
      ok: false,
      code: 'EMPTY_TICKET',
    });

    const missing = setup({
      windowsSend: async (printer) => {
        throw new PrintError(
          'NOT_INSTALLED',
          `Printer "${printer}" is not installed on this computer`,
        );
      },
    });
    expect(await missing.manager.printTicket(windowsJob('Bar'))).toEqual({
      ok: false,
      code: 'NOT_INSTALLED',
      cancelled: false,
      error: 'Printer "Bar" is not installed on this computer',
    });
  });

  it('keeps printing at the other stations when one fails', async () => {
    const env = setup({
      windowsSend: async (printer) => {
        if (printer === 'Pizza Line') throw new Error('The printer is out of paper');
        return null;
      },
    });
    const [cashier, pizza] = await Promise.all([
      env.manager.printTicket(windowsJob('Cashier')),
      env.manager.printTicket(windowsJob('Pizza Line')),
    ]);
    expect(cashier.ok).toBe(true);
    expect(pizza).toMatchObject({
      ok: false,
      code: 'PRINT_FAILED',
      error: 'The printer is out of paper',
    });
    const next = await env.manager.printTicket(windowsJob('Pizza Line'));
    expect(next.ok).toBe(false);
  });

  it('passes on the queue warning when Windows holds the ticket', async () => {
    const env = setup({
      windowsSend: async () =>
        '"Kitchen" is offline. The ticket is waiting in the Windows print queue.',
    });
    expect(await env.manager.printTicket(windowsJob('Kitchen'))).toEqual({
      ok: true,
      warning: '"Kitchen" is offline. The ticket is waiting in the Windows print queue.',
    });
    expect(env.logged[0]).toMatchObject({
      target: 'Kitchen',
      ok: true,
      warning: expect.stringContaining('offline'),
    });
  });

  it('times out a stuck printer, aborts it and frees its queue', async () => {
    let aborted = false;
    const env = setup({
      timeoutMs: 40,
      windowsSend: (_printer, _document, _data, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve(null);
          });
        }),
    });
    const first = await env.manager.printTicket(windowsJob('Kitchen'));
    expect(first).toMatchObject({ ok: false, code: 'TIMEOUT' });
    expect(aborted).toBe(true);
    expect(env.manager.pending()['windows:kitchen'] ?? 0).toBe(0);
  });

  it('logs every outcome with its timing', async () => {
    const env = setup();
    await env.manager.printTicket(windowsJob('Cashier'));
    expect(env.logged).toEqual([
      expect.objectContaining({
        target: 'Cashier',
        kind: 'windows',
        ok: true,
        error: null,
        warning: null,
      }),
    ]);
    expect(typeof env.logged[0]!.ranMs).toBe('number');
  });

  it('checks every printer at once and reports a broken check as an error', async () => {
    const env = setup();
    const checkSpy = vi.fn(async () => {
      throw new Error('WMI is not available');
    });
    const results = await env.manager.check([
      { kind: 'windows', deviceName: 'Cashier' },
      { kind: 'network', host: '10.0.0.9', port: 9100 },
      { kind: 'windows', deviceName: ' ' },
    ]);
    expect(results.map((result) => [result.target, result.state])).toEqual([
      ['Cashier', 'ready'],
      ['10.0.0.9:9100', 'error'],
      ['unnamed printer', 'error'],
    ]);

    const broken = new ParallelPrintManager<FakeBitmap>({
      render: async (html, paperWidthMm) => ({ html, paperWidthMm }),
      encode: () => Buffer.alloc(0),
      windows: { send: async () => null, check: checkSpy },
      network: { send: async () => null, check: checkSpy },
      log: () => ({ record: () => undefined, recent: () => [] }),
    });
    expect(await broken.check([{ kind: 'windows', deviceName: 'Cashier' }])).toEqual([
      { target: 'Cashier', state: 'error', summary: 'WMI is not available', details: [] },
    ]);
  });
});
