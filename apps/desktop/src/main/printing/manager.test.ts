import { describe, expect, it, vi } from 'vitest';
import type { PrintLogEntry } from '@posshope/shared';
import {
  ParallelPrintManager,
  PrintError,
  type InstalledPrinter,
  type NetworkDriver,
  type WindowsDriver,
} from './manager';
import type { PrintLog } from './print-log';

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts how many calls of each step run at the same time. */
function concurrency() {
  let running = 0;
  let max = 0;
  return {
    async around<T>(ms: number, work?: () => T): Promise<T | undefined> {
      running += 1;
      max = Math.max(max, running);
      await tick(ms);
      running -= 1;
      return work?.();
    },
    get max() {
      return max;
    },
  };
}

function setup(
  options: {
    installed?: Record<string, InstalledPrinter>;
    prepareMs?: number;
    handOffMs?: number;
  } = {},
) {
  const installed = options.installed ?? {
    'pizza line': { name: 'Pizza Line', problem: null },
    kitchen: { name: 'Kitchen', problem: null },
    cashier: { name: 'Cashier', problem: null },
  };
  const prepare = concurrency();
  const handOff = concurrency();
  const order: string[] = [];
  const entries: PrintLogEntry[] = [];
  const log: PrintLog = {
    record: (entry) => entries.push({ at: 'now', ...entry }),
    recent: () => entries,
  };
  const windows: WindowsDriver<string> = {
    find: async (name) => installed[name.trim().toLowerCase()] ?? null,
    prepare: async (html) => {
      if (html.includes('blank'))
        throw new PrintError('EMPTY_TICKET', 'The ticket rendered blank, so nothing was printed');
      await prepare.around(options.prepareMs ?? 20);
      return html;
    },
    handOff: async (prepared, printer) => {
      await handOff.around(options.handOffMs ?? 5);
      order.push(`${printer.name}:${prepared}`);
    },
  };
  const sent: Array<{ host: string; copies: number }> = [];
  const network: NetworkDriver = {
    send: async (host, _port, _data, copies) => {
      await tick(10);
      sent.push({ host, copies });
    },
  };
  const manager = new ParallelPrintManager({
    windows,
    network,
    log: () => log,
    windowsTimeoutMs: 1_000,
  });
  return { manager, prepare, handOff, order, entries, sent, windows };
}

const ticket = (deviceName: string, html = 'order 1') => ({ deviceName, html, paperWidthMm: 80 });

describe('ParallelPrintManager: Windows printers', () => {
  it('prepares tickets for different printers in parallel but hands them to the spooler one at a time', async () => {
    const { manager, prepare, handOff, order } = setup();
    const results = await Promise.all([
      manager.printWindows(ticket('Pizza Line')),
      manager.printWindows(ticket('Kitchen')),
      manager.printWindows(ticket('Cashier')),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(prepare.max).toBe(3); // all three rendered at once
    expect(handOff.max).toBe(1); // overlapping silent prints are what dropped tickets in 0.2.0
    expect(order).toHaveLength(3);
  });

  it('keeps printing at the other two printers when one printer fails during the hand-off', async () => {
    const { manager, windows, order } = setup();
    const handOff = windows.handOff;
    windows.handOff = async (prepared, printer, options, signal) => {
      if (printer.name === 'Kitchen') throw new PrintError('PRINT_FAILED', 'Paper out');
      return handOff(prepared, printer, options, signal);
    };
    const [pizza, kitchen, cashier] = await Promise.all([
      manager.printWindows(ticket('Pizza Line', 'order 7')),
      manager.printWindows(ticket('Kitchen', 'order 7')),
      manager.printWindows(ticket('Cashier', 'order 7')),
    ]);
    expect(kitchen).toMatchObject({ ok: false, code: 'PRINT_FAILED', error: 'Paper out' });
    expect(pizza.ok && cashier.ok).toBe(true);
    expect(order.sort()).toEqual(['Cashier:order 7', 'Pizza Line:order 7']);
    // The spooler hand-off is free again for the next order.
    await expect(manager.printWindows(ticket('Kitchen', 'order 8'))).resolves.toMatchObject({
      ok: false,
    });
    await expect(manager.printWindows(ticket('Cashier', 'order 8'))).resolves.toEqual({ ok: true });
  });

  it("prints one printer's tickets in order, one at a time, whatever the letter case", async () => {
    const { manager, prepare, order } = setup();
    await Promise.all([
      manager.printWindows(ticket('Pizza Line', 'first')),
      manager.printWindows(ticket('pizza line', 'second')),
      manager.printWindows(ticket('PIZZA LINE ', 'third')),
    ]);
    expect(prepare.max).toBe(1);
    expect(order).toEqual(['Pizza Line:first', 'Pizza Line:second', 'Pizza Line:third']);
    expect(manager.pending()).toEqual({ 'windows:pizza line': 0 });
  });

  it('reports a printer that is not on this computer with its own code', async () => {
    const { manager } = setup();
    await expect(manager.printWindows(ticket('Upstairs'))).resolves.toEqual({
      ok: false,
      code: 'NOT_INSTALLED',
      cancelled: false,
      error: 'Printer "Upstairs" is not installed on this computer',
    });
  });

  it('never prints a blank ticket and keeps printing the next one', async () => {
    const { manager, order } = setup();
    const [blank, next] = await Promise.all([
      manager.printWindows(ticket('Kitchen', 'blank')),
      manager.printWindows(ticket('Kitchen', 'order 2')),
    ]);
    expect(blank).toMatchObject({ ok: false, code: 'EMPTY_TICKET' });
    expect(next.ok).toBe(true);
    expect(order).toEqual(['Kitchen:order 2']);
  });

  it('refuses unusable jobs before queueing them', async () => {
    const { manager } = setup();
    await expect(manager.printWindows(ticket(' '))).resolves.toMatchObject({ code: 'INVALID_JOB' });
    await expect(manager.printWindows(ticket('Kitchen', ''))).resolves.toMatchObject({
      code: 'INVALID_JOB',
    });
  });

  it('passes on what Windows reports about the printer as a warning', async () => {
    const { manager } = setup({
      installed: { kitchen: { name: 'Kitchen', problem: 'is offline' } },
    });
    await expect(manager.printWindows(ticket('Kitchen'))).resolves.toEqual({
      ok: true,
      warning: '"Kitchen" is offline. The ticket is waiting in the Windows print queue.',
    });
  });

  it('gives up on a stuck printer, stops its work and moves on to the next ticket', async () => {
    const { manager, windows } = setup();
    const aborted = vi.fn();
    windows.handOff = async (_prepared, _printer, _options, signal) => {
      signal.addEventListener('abort', aborted);
      await new Promise(() => undefined);
    };
    const stuck = manager.printWindows(ticket('Cashier'));
    await expect(stuck).resolves.toMatchObject({ ok: false, code: 'TIMEOUT' });
    expect(aborted).toHaveBeenCalledOnce();
  }, 5_000);

  it('logs every job with its printer, outcome and timing', async () => {
    const { manager, entries } = setup();
    await manager.printWindows(ticket('Kitchen'));
    await manager.printWindows(ticket('Upstairs'));
    expect(entries.map(({ target, kind, ok }) => ({ target, kind, ok }))).toEqual([
      { target: 'Kitchen', kind: 'windows', ok: true },
      { target: 'Upstairs', kind: 'windows', ok: false },
    ]);
  });
});

describe('ParallelPrintManager: network printers', () => {
  it('prints every copy and works alongside the Windows printers', async () => {
    const { manager, sent } = setup();
    const [network, windows] = await Promise.all([
      manager.printNetwork({
        host: '192.168.1.50',
        port: 9100,
        data: Buffer.from([0x1b, 0x40]),
        copies: 2,
      }),
      manager.printWindows(ticket('Kitchen')),
    ]);
    expect(network.ok && windows.ok).toBe(true);
    expect(sent).toEqual([{ host: '192.168.1.50', copies: 2 }]);
  });

  it('refuses a bad address or an empty job', async () => {
    const { manager } = setup();
    await expect(
      manager.printNetwork({ host: '192.168.1.50', port: 0, data: Buffer.from([1]) }),
    ).resolves.toMatchObject({ code: 'INVALID_JOB' });
    await expect(
      manager.printNetwork({ host: '192.168.1.50', port: 9100, data: Buffer.alloc(0) }),
    ).resolves.toMatchObject({ code: 'INVALID_JOB' });
  });
});
