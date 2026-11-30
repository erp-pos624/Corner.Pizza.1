import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultTemplateFor,
  type TicketPrintJob,
  type MenuItemDto,
  type PrinterDto,
} from '@posshope/shared';
import { setBridge } from './bridge';
import {
  jobsForOrder,
  planPrintRun,
  resetPrintCaches,
  sampleOrder,
  stationLines,
} from './print-service';
import { buildTestScenarios, runPrintTest } from './print-test';
import type { PrintableOrder } from './receipt';

/**
 * Mirrors the client's live setup (read from production): Cashier prints the
 * receipt for till, website and Talabat orders; Pizza line and Kitchen
 * upstairs print selected categories, and both take drinks and desserts.
 */
const base: Omit<PrinterDto, 'id' | 'name' | 'role' | 'template' | 'deviceName'> = {
  branchId: 'branch-main',
  connection: 'SPOOLER',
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
  name: 'Cashier',
  role: 'CUSTOMER_RECEIPT',
  deviceName: 'Cashier',
  channels: ['TALABAT', 'ONLINE', 'POS'],
  template: defaultTemplateFor('CUSTOMER_RECEIPT'),
};
const pizzaLine: PrinterDto = {
  ...base,
  id: 'pizza',
  name: 'Pizza line',
  role: 'KITCHEN_BY_CATEGORY',
  deviceName: 'Pizza Line',
  categoryIds: ['cat-pizza', 'cat-calzones', 'cat-drinks', 'cat-desserts'],
  template: { ...defaultTemplateFor('KITCHEN_BY_CATEGORY'), fontScale: 'LARGE' },
};
const upstairs: PrinterDto = {
  ...base,
  id: 'upstairs',
  name: 'Kitchen upstairs',
  role: 'KITCHEN_BY_CATEGORY',
  deviceName: 'Kitchen',
  categoryIds: ['cat-wings', 'cat-apps', 'cat-drinks', 'cat-desserts'],
  template: { ...defaultTemplateFor('KITCHEN_BY_CATEGORY'), fontScale: 'LARGE' },
};
const live = [cashier, pizzaLine, upstairs];

function item(
  id: string,
  name: string,
  categoryId: string,
  price: string,
  extra: Partial<MenuItemDto> = {},
): MenuItemDto {
  return {
    id,
    sku: id,
    name,
    nameEn: name,
    nameAr: null,
    description: null,
    descriptionEn: null,
    descriptionAr: null,
    imageUrl: null,
    categoryId,
    categoryName: null,
    categoryNameEn: null,
    categoryNameAr: null,
    kind: 'PIZZA',
    basePrice: price,
    costPrice: '0',
    prepMinutes: 10,
    isAvailable: true,
    isSoldOut: false,
    soldOutReason: null,
    isFeatured: false,
    hasSizes: false,
    taxInclusive: true,
    sizes: [],
    recipe: null,
    recipes: [],
    createdAt: '',
    updatedAt: '',
    ...extra,
  };
}

const menu: MenuItemDto[] = [
  item('cola', 'V-Cola', 'cat-drinks', '30.00'),
  item('pepperoni', 'Pepperoni', 'cat-pizza', '250.00', {
    sizes: [
      {
        id: 's',
        name: 'Medium',
        nameEn: 'Medium',
        nameAr: null,
        price: '210.00',
        ingredientMultiplier: 1,
        isDefault: true,
        sortOrder: 0,
      },
    ],
  }),
  item('retired', 'Retired Pizza', 'cat-pizza', '1.00', { isAvailable: false }),
  item('wings', 'BBQ Wings', 'cat-wings', '140.00'),
];

const line = (name: string, categoryId: string): PrintableOrder['lines'][number] => ({
  name,
  sizeName: null,
  quantity: 1,
  toppings: [],
  note: null,
  lineTotal: '100.00',
  categoryId,
});

const websiteOrder = (lines: PrintableOrder['lines']): PrintableOrder => ({
  ...sampleOrder(),
  channel: 'ONLINE',
  type: 'DELIVERY',
  lines,
});

afterEach(() => {
  setBridge(null);
  resetPrintCaches();
});

describe('strict category routing', () => {
  it('gives a category station only its own items, and nothing when it has no categories', () => {
    const order = websiteOrder([line('Pepperoni', 'cat-pizza'), line('BBQ Wings', 'cat-wings')]);
    expect(stationLines(pizzaLine, order).map((entry) => entry.name)).toEqual(['Pepperoni']);
    expect(stationLines({ ...pizzaLine, categoryIds: [] }, order)).toEqual([]);
    expect(stationLines(cashier, order)).toHaveLength(2);
  });

  it('routes a website order to the receipt printer and only the stations with matching items', () => {
    const pizzaOnly = websiteOrder([line('Pepperoni', 'cat-pizza')]);
    const plan = planPrintRun(
      jobsForOrder(pizzaOnly, { kitchen: true, receipts: true }),
      live,
      null,
    );
    expect(plan.tickets.map((ticket) => `${ticket.job}:${ticket.printer.name}`)).toEqual([
      'KITCHEN:Pizza line',
      'CUSTOMER_RECEIPT:Cashier',
    ]);
    expect(plan.notNeeded).toEqual([
      { job: 'KITCHEN', printer: upstairs, reason: 'NO_MATCHING_ITEMS' },
    ]);
  });

  it('prints a shared category (drinks) at both stations, and never an empty slip', () => {
    const drinks = websiteOrder([line('V-Cola', 'cat-drinks')]);
    const plan = planPrintRun([{ job: 'KITCHEN', order: drinks }], live, null);
    expect(plan.tickets.map((ticket) => ticket.printer.name)).toEqual([
      'Pizza line',
      'Kitchen upstairs',
    ]);
    expect(plan.tickets.every((ticket) => ticket.items.length > 0)).toBe(true);
  });

  it('adds the dispatch slip for deliveries and skips printers set to other channels', () => {
    const order = websiteOrder([line('Pepperoni', 'cat-pizza')]);
    expect(jobsForOrder(order, { kitchen: false, receipts: true }).map((job) => job.job)).toEqual([
      'CUSTOMER_RECEIPT',
      'DELIVERY_DISPATCH',
    ]);
    const tillOnly = { ...cashier, channels: ['POS' as const] };
    expect(
      planPrintRun([{ job: 'CUSTOMER_RECEIPT', order }], [tillOnly], null).notNeeded[0]?.reason,
    ).toBe('OTHER_CHANNEL');
  });
});

describe('all-printers test scenarios', () => {
  it('builds a till order and a website order from items on sale, one per station', () => {
    const [pos, online] = buildTestScenarios(live, menu, null);
    expect(pos!.order.channel).toBe('POS');
    expect(online!.order.channel).toBe('ONLINE');
    expect(online!.order.type).toBe('DELIVERY');
    // Each station's own (not shared) category is preferred; the retired item is never used.
    expect(pos!.order.lines.map((entry) => entry.name)).toEqual(['Pepperoni', 'BBQ Wings']);
    expect(pos!.order.lines[0]).toMatchObject({
      sizeName: 'Medium',
      quantity: 2,
      lineTotal: '420.00',
    });
    expect(pos!.order.notes).toContain('TEST');
  });

  it('builds a website order for one station and expects the other station to stay silent', () => {
    const one = buildTestScenarios(live, menu, null).find(
      (scenario) => scenario.id === 'ONLINE_ONE_STATION',
    )!;
    expect(one.available).toBe(true);
    expect(one.order.lines.map((entry) => entry.name)).toEqual(['Pepperoni']);
    expect(one.expectSilent).toEqual(['Kitchen upstairs']);
  });

  it('is unavailable with fewer than two category stations', () => {
    const one = buildTestScenarios([cashier, pizzaLine], menu, null).find(
      (scenario) => scenario.id === 'ONLINE_ONE_STATION',
    )!;
    expect(one).toMatchObject({ available: false, unavailableReason: 'NEEDS_TWO_STATIONS' });
  });

  it('in a browser, prepares every printer\'s exact ticket and marks the silent station "not needed"', async () => {
    const one = buildTestScenarios(live, menu, null).find(
      (scenario) => scenario.id === 'ONLINE_ONE_STATION',
    )!;
    const run = await runPrintTest(one, live, null);
    expect(run.silent).toBe(false);
    expect(run.routingErrors).toEqual([]);
    const byName = Object.fromEntries(run.rows.map((row) => [row.printer.name, row]));
    expect(byName['Pizza line']).toMatchObject({ status: 'ready', items: ['Pepperoni'] });
    expect(byName['Pizza line']!.html).toContain('font-size:17.5px'); // its saved LARGE layout
    expect(byName['Cashier']).toMatchObject({ status: 'ready', items: ['Pepperoni'] });
    expect(byName['Kitchen upstairs']).toMatchObject({
      status: 'not-needed',
      notNeeded: 'NO_MATCHING_ITEMS',
      html: null,
    });
  });

  it('on the desktop app, sends every ticket together and reports each printer', async () => {
    const sent: Array<{ deviceName: string }> = [];
    setBridge({
      printing: {
        listPrinters: async () => [],
        printTicket: vi.fn(async (job: TicketPrintJob) => {
          const deviceName =
            job.target.kind === 'windows' ? job.target.deviceName : job.target.host;
          sent.push({ deviceName });
          return deviceName === 'Kitchen'
            ? {
                ok: true as const,
                warning: '"Kitchen" is offline. The ticket is waiting in the Windows print queue.',
              }
            : { ok: true as const };
        }),
      },
    } as never);
    const [, online] = buildTestScenarios(live, menu, null);
    const run = await runPrintTest(online!, live, null);
    expect(run.silent).toBe(true);
    expect(sent.map((job) => job.deviceName).sort()).toEqual(['Cashier', 'Kitchen', 'Pizza Line']);
    const status = Object.fromEntries(run.rows.map((row) => [row.printer.name, row.status]));
    expect(status).toEqual({
      'Pizza line': 'printed',
      'Kitchen upstairs': 'warning',
      Cashier: 'printed',
    });
  });
});
