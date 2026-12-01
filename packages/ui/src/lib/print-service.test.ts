import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultTemplateFor, type PrinterDto, type TicketPrintJob } from '@posshope/shared';
import { setBridge } from './bridge';
import {
  blocksFor,
  checkStations,
  dispatchJobs,
  resetPrintCaches,
  sampleOrder,
  unroutedKitchenLines,
} from './print-service';
import { receiptToHtml, type PrintableOrder } from './receipt';

/**
 * The client's three stations as saved in the dashboard: a customer receipt
 * at the cashier, pizza categories on the pizza line, everything else on the
 * kitchen printer. Each has its own template; none of it may be overridden.
 */
const base: Omit<PrinterDto, 'id' | 'name' | 'role' | 'template'> = {
  branchId: 'b',
  connection: 'SPOOLER',
  deviceName: null,
  host: null,
  port: 9100,
  paperWidth: 80,
  categoryIds: [],
  channels: [],
  copies: 1,
  isActive: true,
  sortOrder: 0,
  updatedAt: '',
};
const cashier: PrinterDto = {
  ...base,
  id: 'cashier',
  name: 'cashier',
  role: 'CUSTOMER_RECEIPT',
  deviceName: 'XP-80C Cashier',
  template: { ...defaultTemplateFor('CUSTOMER_RECEIPT'), footerEn: 'CASHIER-FOOTER' },
};
const pizzaLine: PrinterDto = {
  ...base,
  id: 'pizza',
  name: 'pizza line',
  role: 'KITCHEN_BY_CATEGORY',
  categoryIds: ['cat-pizza'],
  deviceName: 'XP-80C Pizza',
  template: { ...defaultTemplateFor('KITCHEN_BY_CATEGORY'), headerNote: 'PIZZA-HEADER' },
};
const kitchen: PrinterDto = {
  ...base,
  id: 'kitchen',
  name: 'kitchen',
  role: 'KITCHEN_BY_CATEGORY',
  categoryIds: ['cat-apps', 'cat-hoagies'],
  connection: 'NETWORK',
  host: '192.168.1.50',
  template: { ...defaultTemplateFor('KITCHEN_BY_CATEGORY'), headerNote: 'KITCHEN-HEADER' },
};
const stations = [cashier, pizzaLine, kitchen];

function order(): PrintableOrder {
  return {
    ...sampleOrder(),
    channel: 'POS',
    externalRef: null,
    orderNumber: '10001',
    lines: [
      {
        name: 'Pepperoni',
        sizeName: 'L',
        quantity: 1,
        toppings: ['Mushrooms'],
        note: null,
        lineTotal: '300.00',
        categoryId: 'cat-pizza',
      },
      {
        name: 'Buffalo Chicken Hoagie',
        sizeName: null,
        quantity: 1,
        toppings: [],
        note: null,
        lineTotal: '220.00',
        categoryId: 'cat-hoagies',
      },
      {
        name: 'French Fries',
        sizeName: null,
        quantity: 1,
        toppings: [],
        note: null,
        lineTotal: '60.00',
        categoryId: 'cat-apps',
      },
    ],
  };
}

type WindowsJob = TicketPrintJob & { deviceName: string };
type NetworkJob = TicketPrintJob & { host: string; port: number };
let htmlJobs: WindowsJob[];
let rawJobs: NetworkJob[];

/** Splits the desktop bridge's single printTicket call by printer kind. */
function byTarget(
  windows: (job: WindowsJob) => unknown,
  network: (job: NetworkJob) => unknown = async () => ({ ok: true as const }),
) {
  return async (job: TicketPrintJob) =>
    job.target.kind === 'windows'
      ? windows({ ...job, deviceName: job.target.deviceName })
      : network({ ...job, host: job.target.host, port: job.target.port });
}

function installBridge(options: { installed?: string[] } = {}): void {
  htmlJobs = [];
  rawJobs = [];
  setBridge({
    printing: {
      listPrinters: vi.fn(async () =>
        (options.installed ?? ['XP-80C Cashier', 'XP-80C Pizza']).map((name) => ({
          name,
          displayName: name,
          isDefault: false,
        })),
      ),
      // Like the desktop print manager: the Windows printer must be installed
      // here (letter case ignored), otherwise the job comes back NOT_INSTALLED.
      printTicket: vi.fn(
        byTarget(
          (job) => {
            const installed = (options.installed ?? ['XP-80C Cashier', 'XP-80C Pizza']).map(
              (name) => name.toLowerCase(),
            );
            if (!installed.includes(job.deviceName.trim().toLowerCase())) {
              return {
                ok: false as const,
                code: 'NOT_INSTALLED' as const,
                cancelled: false,
                error: `Printer "${job.deviceName}" is not installed on this computer`,
              };
            }
            htmlJobs.push(job);
            return { ok: true as const };
          },
          (job) => {
            rawJobs.push(job);
            return { ok: true as const };
          },
        ),
      ),
    },
  } as never);
}

const rawText = (job: NetworkJob): string => job.html;

beforeEach(() => {
  resetPrintCaches();
  installBridge();
});
afterEach(() => setBridge(null));

describe('station dispatch for a new order', () => {
  it('prints at all three stations, each with its own template and only its own items', async () => {
    const results = await dispatchJobs({
      jobs: [
        { job: 'KITCHEN', order: order() },
        { job: 'CUSTOMER_RECEIPT', order: order() },
      ],
      printers: stations,
      settings: null,
      dedupeKey: 'order-1',
    });

    expect(results.get('KITCHEN')?.sent.sort()).toEqual(['kitchen', 'pizza line']);
    expect(results.get('CUSTOMER_RECEIPT')?.sent).toEqual(['cashier']);

    const byDevice = new Map(htmlJobs.map((job) => [job.deviceName, job.html]));
    const cashierHtml = byDevice.get('XP-80C Cashier')!;
    const pizzaHtml = byDevice.get('XP-80C Pizza')!;
    const kitchenText = rawText(rawJobs[0]!);

    // Cashier: full receipt with prices and its own footer, every line.
    expect(cashierHtml).toContain('CASHIER-FOOTER');
    expect(cashierHtml).toContain('Pepperoni');
    expect(cashierHtml).toContain('French Fries');
    expect(cashierHtml).toMatch(/TOTAL/u);

    // Pizza line: only pizza, its own header, no money.
    expect(pizzaHtml).toContain('PIZZA-HEADER');
    expect(pizzaHtml).toContain('Pepperoni');
    expect(pizzaHtml).toContain('+ Extra: Mushrooms');
    expect(pizzaHtml).not.toContain('Hoagie');
    expect(pizzaHtml).not.toContain('French Fries');
    expect(pizzaHtml).not.toMatch(/TOTAL|300\.00/u);

    // Kitchen (network ESC/POS): hoagie and fries only, its own header.
    expect(kitchenText).toContain('KITCHEN-HEADER');
    expect(kitchenText).toContain('Buffalo Chicken Hoagie');
    expect(kitchenText).toContain('French Fries');
    expect(kitchenText).not.toContain('Pepperoni');
    expect(rawJobs[0]!.host).toBe('192.168.1.50');
  });

  it('sends each station exactly the HTML of its saved template, paper width and font size', async () => {
    const wide = { ...pizzaLine, paperWidth: 58 as const, copies: 2 };
    await dispatchJobs({
      jobs: [
        { job: 'KITCHEN', order: order() },
        { job: 'CUSTOMER_RECEIPT', order: order() },
      ],
      printers: [cashier, wide, kitchen],
      settings: null,
      dedupeKey: 'order-template',
    });
    const expected = (printer: PrinterDto, kind: 'CUSTOMER' | 'KITCHEN') =>
      receiptToHtml(
        blocksFor(printer, kind, order(), null),
        printer.paperWidth,
        printer.template.fontScale,
      );
    const cashierJob = htmlJobs.find((job) => job.deviceName === 'XP-80C Cashier')!;
    const pizzaJob = htmlJobs.find((job) => job.deviceName === 'XP-80C Pizza')!;
    expect(cashierJob.html).toBe(expected(cashier, 'CUSTOMER'));
    expect(cashierJob).toMatchObject({ paperWidthMm: 80, copies: cashier.copies });
    expect(pizzaJob.html).toBe(expected(wide, 'KITCHEN'));
    expect(pizzaJob).toMatchObject({ paperWidthMm: 58, copies: 2 });
    expect(rawJobs[0]!.html).toBe(expected(kitchen, 'KITCHEN'));
  });

  it('skips a station with no matching items, and one with no categories at all', async () => {
    const pizzaOnly = {
      ...order(),
      lines: order().lines.filter((line) => line.categoryId === 'cat-pizza'),
    };
    const empty = { ...kitchen, id: 'empty', name: 'empty', host: '192.168.1.60', categoryIds: [] };
    const results = await dispatchJobs({
      jobs: [
        { job: 'KITCHEN', order: pizzaOnly },
        { job: 'CUSTOMER_RECEIPT', order: pizzaOnly },
      ],
      printers: [...stations, empty],
      settings: null,
      dedupeKey: 'order-pizza-only',
    });
    expect(results.get('KITCHEN')?.sent).toEqual(['pizza line']);
    expect(results.get('CUSTOMER_RECEIPT')?.sent).toEqual(['cashier']);
    expect(rawJobs).toHaveLength(0);
  });

  it('hands the jobs to the desktop app in order: kitchen stations first, then the receipt', async () => {
    // The desktop app prints Windows jobs one after another in this order;
    // printing them simultaneously dropped every ticket but the last.
    await dispatchJobs({
      jobs: [
        { job: 'KITCHEN', order: order() },
        { job: 'CUSTOMER_RECEIPT', order: order() },
      ],
      printers: stations,
      settings: null,
    });
    expect(htmlJobs.map((job) => job.deviceName)).toEqual(['XP-80C Pizza', 'XP-80C Cashier']);
    expect(rawJobs).toHaveLength(1);
  });

  it('never prints the same order twice at a station', async () => {
    const run = () =>
      dispatchJobs({
        jobs: [{ job: 'KITCHEN', order: order() }],
        printers: stations,
        settings: null,
        dedupeKey: 'order-1',
      });
    await Promise.all([run(), run()]);
    await run();
    expect(htmlJobs).toHaveLength(1);
    expect(rawJobs).toHaveLength(1);
  });

  it('reports the real outcome to a repeat dispatch, and lets a failed ticket print again', async () => {
    let attempts = 0;
    setBridge({
      printing: {
        listPrinters: async () => [],
        printTicket: async () => {
          attempts += 1;
          await new Promise((resolve) => setTimeout(resolve, 10));
          return attempts === 1
            ? {
                ok: false as const,
                code: 'PRINT_FAILED' as const,
                cancelled: false,
                error: 'Paper out',
              }
            : { ok: true as const };
        },
      },
    } as never);
    const run = () =>
      dispatchJobs({
        jobs: [{ job: 'CUSTOMER_RECEIPT', order: order() }],
        printers: stations,
        settings: null,
        dedupeKey: 'order-2',
      });
    // Two dispatches of the same order at once share one attempt and both see it fail.
    const [first, second] = await Promise.all([run(), run()]);
    expect(attempts).toBe(1);
    expect(first.get('CUSTOMER_RECEIPT')?.failed).toEqual([
      { printer: 'cashier', error: 'Paper out' },
    ]);
    expect(second.get('CUSTOMER_RECEIPT')?.failed).toEqual([
      { printer: 'cashier', error: 'Paper out' },
    ]);
    // The failed ticket is not locked: the next dispatch prints it.
    const retry = await run();
    expect(attempts).toBe(2);
    expect(retry.get('CUSTOMER_RECEIPT')?.sent).toEqual(['cashier']);
  });

  it('matches the saved Windows printer name regardless of letter case', async () => {
    installBridge({ installed: ['xp-80c cashier', 'XP-80C PIZZA'] });
    const results = await dispatchJobs({
      jobs: [{ job: 'CUSTOMER_RECEIPT', order: order() }],
      printers: stations,
      settings: null,
    });
    expect(results.get('CUSTOMER_RECEIPT')?.sent).toEqual(['cashier']);
    // The till sends the name as saved in the dashboard; the desktop print
    // manager matches it to the installed printer (see manager.test.ts).
    expect(htmlJobs[0]?.deviceName).toBe('XP-80C Cashier');
  });

  it('reports a station whose printer is not installed on this computer', async () => {
    installBridge({ installed: ['XP-80C Cashier'] });
    const results = await dispatchJobs({
      jobs: [{ job: 'KITCHEN', order: order() }],
      printers: stations,
      settings: null,
    });
    const kitchenResult = results.get('KITCHEN')!;
    expect(kitchenResult.sent).toEqual(['kitchen']);
    expect(kitchenResult.skipped).toEqual([
      { printer: 'pizza line', reason: 'Printer "XP-80C Pizza" is not installed on this computer' },
    ]);
    expect(kitchenResult.noRoute).toBe(false);
  });

  it('keeps printing at the other stations when one fails', async () => {
    setBridge({
      printing: {
        listPrinters: async () => [
          { name: 'XP-80C Cashier', displayName: '', isDefault: false },
          { name: 'XP-80C Pizza', displayName: '', isDefault: false },
        ],
        printTicket: byTarget(
          (job) =>
            job.deviceName === 'XP-80C Pizza'
              ? {
                  ok: false as const,
                  code: 'PRINT_FAILED' as const,
                  cancelled: false,
                  error: 'Paper out',
                }
              : { ok: true as const },
          async () => {
            throw new Error('socket closed');
          },
        ),
      },
    } as never);
    const results = await dispatchJobs({
      jobs: [
        { job: 'KITCHEN', order: order() },
        { job: 'CUSTOMER_RECEIPT', order: order() },
      ],
      printers: stations,
      settings: null,
    });
    expect(results.get('CUSTOMER_RECEIPT')?.sent).toEqual(['cashier']);
    expect(results.get('KITCHEN')?.failed).toEqual([
      { printer: 'pizza line', error: 'Paper out' },
      { printer: 'kitchen', error: 'socket closed' },
    ]);
  });

  it('leaves the saved printer settings untouched', async () => {
    const snapshot = JSON.stringify(stations);
    await dispatchJobs({
      jobs: [{ job: 'KITCHEN', order: order() }],
      printers: stations,
      settings: null,
    });
    expect(JSON.stringify(stations)).toBe(snapshot);
  });
});

/**
 * The client's live setup (read from production, never changed): two kitchen
 * category stations and the cashier receipt, all Windows printers, with the
 * cashier receipt going to the same "Pizza Line" printer as the pizza tickets.
 */
describe("the client's three Windows stations", () => {
  const live = [
    {
      ...pizzaLine,
      id: 'p',
      name: 'Pizza line',
      deviceName: 'Pizza Line',
      channels: ['POS', 'ONLINE', 'TALABAT'] as PrinterDto['channels'],
    },
    {
      ...kitchen,
      id: 'k',
      name: 'Kitchen',
      connection: 'SPOOLER' as const,
      host: null,
      deviceName: 'Kitchen',
      channels: ['TALABAT', 'ONLINE', 'POS'] as PrinterDto['channels'],
    },
    { ...cashier, id: 'c', name: 'Cashier', deviceName: 'Pizza Line' },
  ];

  it('sends a ticket to every station, the shared printer included', async () => {
    installBridge({ installed: ['Pizza Line', 'Kitchen'] });
    const results = await dispatchJobs({
      jobs: [
        { job: 'KITCHEN', order: order() },
        { job: 'CUSTOMER_RECEIPT', order: order() },
      ],
      printers: live,
      settings: null,
      dedupeKey: 'order-live',
    });
    expect(results.get('KITCHEN')?.sent).toEqual(['Pizza line', 'Kitchen']);
    expect(results.get('CUSTOMER_RECEIPT')?.sent).toEqual(['Cashier']);
    expect(htmlJobs.map((job) => job.deviceName)).toEqual(['Pizza Line', 'Kitchen', 'Pizza Line']);
    expect(results.get('KITCHEN')?.unrouted).toEqual([]);
  });

  it('passes on a warning when Windows reports the printer offline', async () => {
    setBridge({
      printing: {
        listPrinters: async () => [{ name: 'Pizza Line', displayName: '', isDefault: false }],
        printTicket: async () => ({
          ok: true as const,
          warning: '"Pizza Line" is offline. The ticket is waiting in the Windows print queue.',
        }),
      },
    } as never);
    const results = await dispatchJobs({
      jobs: [{ job: 'CUSTOMER_RECEIPT', order: order() }],
      printers: live,
      settings: null,
    });
    const receipt = results.get('CUSTOMER_RECEIPT')!;
    expect(receipt.sent).toEqual(['Cashier']);
    expect(receipt.warnings).toEqual([
      {
        printer: 'Cashier',
        warning: '"Pizza Line" is offline. The ticket is waiting in the Windows print queue.',
      },
    ]);
  });
});

describe('unroutedKitchenLines', () => {
  it('names the lines whose category no kitchen station prints', async () => {
    const extra = {
      ...order(),
      lines: [
        ...order().lines,
        {
          name: 'Cola',
          sizeName: null,
          quantity: 1,
          toppings: [],
          note: null,
          lineTotal: '30.00',
          categoryId: 'cat-drinks',
        },
      ],
    };
    expect(unroutedKitchenLines(stations, extra).map((line) => line.name)).toEqual(['Cola']);
    const results = await dispatchJobs({
      jobs: [{ job: 'KITCHEN', order: extra }],
      printers: stations,
      settings: null,
    });
    expect(results.get('KITCHEN')?.unrouted).toEqual(['Cola']);
  });

  it('is empty when an "all items" kitchen printer is active, or no kitchen printer exists', () => {
    const all: PrinterDto = { ...pizzaLine, id: 'all', role: 'KITCHEN_ALL', categoryIds: [] };
    expect(unroutedKitchenLines([...stations, all], order())).toEqual([]);
    expect(unroutedKitchenLines([cashier], order())).toEqual([]);
  });
});

describe('checkStations', () => {
  it('asks the desktop app about every configured printer, by name or address', async () => {
    const checkPrinters = vi.fn(async (targets: unknown[]) =>
      targets.map((target, index) => ({
        target: JSON.stringify(target),
        state: index === 0 ? ('ready' as const) : ('error' as const),
        summary: index === 0 ? 'Ready' : 'Offline',
        details: ['Port: USB001'],
      })),
    );
    setBridge({ printing: { checkPrinters } } as never);
    const unnamed: PrinterDto = { ...cashier, id: 'bar', name: 'bar', deviceName: '  ' };
    const results = await checkStations([cashier, unnamed, kitchen]);
    expect(checkPrinters).toHaveBeenCalledWith([
      { kind: 'windows', deviceName: 'XP-80C Cashier' },
      { kind: 'network', host: '192.168.1.50', port: 9100 },
    ]);
    expect(results.map((result) => [result.printer.id, result.state, result.summary])).toEqual([
      ['cashier', 'ready', 'Ready'],
      ['bar', 'not-configured', 'No Windows printer name is set'],
      ['kitchen', 'error', 'Offline'],
    ]);
  });

  it('says the check needs the desktop app in a browser', async () => {
    setBridge(null);
    const [result] = await checkStations([cashier]);
    expect(result?.state).toBe('unsupported');
  });
});
