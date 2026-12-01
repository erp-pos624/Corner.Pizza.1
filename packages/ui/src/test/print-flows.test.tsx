/**
 * End-to-end print flows on the till, against the client's live Printers &
 * receipts setup (fixtures/live-printers.json): orders rung up on the till
 * and website orders (takeaway and delivery, cash and card) go through the
 * real station printing code down to the desktop bridge, which records every
 * ticket. With PRINT_E2E_OUT set, the recorded tickets are written there so
 * the Windows workflow can print them on three real spooler printers.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook } from '@testing-library/react';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ReactNode } from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OrderDto,
  PrintResult,
  PrinterDto,
  SettingsDto,
  TicketPrintJob,
} from '@posshope/shared';

const live = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'live-printers.json'), 'utf8'),
) as {
  printers: PrinterDto[];
  items: Record<string, { nameAr: string; categoryId: string; category: string }>;
};

const apiMock = vi.hoisted(() => ({
  ordersList: vi.fn(),
  printersList: vi.fn(),
  settingsGet: vi.fn(),
}));
vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      orders: { ...actual.api.orders, list: apiMock.ordersList },
      printers: { ...actual.api.printers, list: apiMock.printersList },
      settings: { ...actual.api.settings, get: apiMock.settingsGet },
    },
  };
});

import { WebsiteOrderPrinter } from '../components/printers/WebsiteOrderPrinter';
import { useStationPrinting } from '../hooks/useStationPrinting';
import { setBridge } from '../lib/bridge';
import { presetFor, saveDeviceConfig } from '../lib/device';
import { resetPrintCaches } from '../lib/print-service';
import { useAuthStore } from '../store/auth';

const settings = {
  name: 'Corner Pizza',
  receiptAddress: 'EASTERN COURT, REHAB 2',
  address: 'Eastern Court G63, Second New Cairo',
  phone: '01557075252',
  website: 'eatcornerpizza.com',
  taxRate: '14.00',
  currency: 'EGP',
} as unknown as SettingsDto;

let sequence = 0;
function line(
  name: string,
  quantity: number,
  price: number,
  extra: Partial<OrderDto['items'][number]> = {},
) {
  const item = live.items[name]!;
  sequence += 1;
  return {
    id: `item-${sequence}`,
    menuItemId: `menu-${name}`,
    categoryId: item.categoryId,
    name,
    nameEn: name,
    nameAr: item.nameAr,
    imageUrl: null,
    sizeId: null,
    sizeName: null,
    sizeNameEn: null,
    sizeNameAr: null,
    quantity,
    prepMinutes: 10,
    unitPrice: price.toFixed(2),
    toppingsTotal: '0.00',
    lineTotal: (price * quantity).toFixed(2),
    taxInclusive: true,
    unitCost: '0.00',
    specialInstructions: null,
    toppings: [],
    ...extra,
  };
}

function order(
  id: string,
  shortNumber: number,
  items: OrderDto['items'],
  extra: Partial<OrderDto> = {},
): OrderDto {
  const subtotal = items.reduce((sum, item) => sum + Number(item.lineTotal), 0);
  const total = subtotal + Number(extra.deliveryFee ?? 0);
  return {
    id,
    orderNumber: `ORD-20261201-${shortNumber}`,
    shortNumber,
    offlineCapturedAt: null,
    needsReview: false,
    syncConflicts: [],
    type: 'TAKEAWAY',
    channel: 'POS',
    status: 'confirmed',
    branchId: 'main',
    customerId: null,
    customerName: null,
    customerPhone: null,
    customerAddress: null,
    customerLat: null,
    customerLng: null,
    deliveryZoneId: null,
    deliveryZoneName: null,
    tableId: null,
    tableNumber: null,
    cashierId: 'u1',
    cashierName: 'Cashier',
    shiftId: 's1',
    deliveryDriverId: null,
    deliveryDriverName: null,
    deliveryStatus: null,
    subtotal: subtotal.toFixed(2),
    discount: '0.00',
    discountLabel: null,
    discountLabelEn: null,
    discountLabelAr: null,
    tax: (total - total / 1.14).toFixed(2),
    taxIncluded: (total - total / 1.14).toFixed(2),
    deliveryFee: '0.00',
    total: total.toFixed(2),
    amountPaid: total.toFixed(2),
    changeDue: '0.00',
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
    isCod: false,
    refundedTotal: '0.00',
    notes: null,
    externalRef: null,
    items,
    payments: [{ method: 'CASH', amount: total.toFixed(2) }] as OrderDto['payments'],
    refunds: [],
    creditNotes: [],
    invoice: null,
    inventoryDeducted: true,
    createdAt: `2026-12-01T10:${String(shortNumber % 60).padStart(2, '0')}:00.000Z`,
    updatedAt: '2026-12-01T10:00:00.000Z',
    completedAt: null,
    settledAt: null,
    ...extra,
  };
}

interface Recorded {
  scenario: string;
  order: string;
  printer: string;
  job: TicketPrintJob;
}
const recorded: Recorded[] = [];
let scenario = '';
let printTicket: ReturnType<typeof vi.fn>;
let checkPrinters: ReturnType<typeof vi.fn>;

const printerName = (job: TicketPrintJob): string =>
  job.target.kind === 'windows' ? job.target.deviceName : `${job.target.host}:${job.target.port}`;
const orderOf = (job: TicketPrintJob): string => /Order #(\d+)/u.exec(job.html)?.[1] ?? '?';
const ticketsFor = (orderNumber: number) =>
  recorded.filter((entry) => entry.order === String(orderNumber));
const sentTo = (orderNumber: number) =>
  ticketsFor(orderNumber)
    .map((entry) => entry.printer)
    .sort();

function wrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  resetPrintCaches();
  printTicket = vi.fn(async (job: TicketPrintJob): Promise<PrintResult> => {
    recorded.push({ scenario, order: orderOf(job), printer: printerName(job), job });
    return { ok: true };
  });
  checkPrinters = vi.fn(async () => []);
  setBridge({
    printing: {
      printTicket,
      checkPrinters,
      listPrinters: vi.fn(async () => []),
      recentJobs: vi.fn(async () => []),
    },
  } as never);
  saveDeviceConfig(presetFor('POS'));
  useAuthStore.setState({
    status: 'authenticated',
    user: { id: 'u1', role: 'CASHIER', name: 'Cashier' } as never,
  } as never);
  apiMock.ordersList.mockReset();
  apiMock.printersList.mockResolvedValue(live.printers);
  apiMock.settingsGet.mockResolvedValue(settings);
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  const out = process.env.PRINT_E2E_OUT;
  if (!out) return;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    JSON.stringify(
      recorded.map(({ scenario: name, order: number, printer, job }) => ({
        scenario: name,
        order: number,
        printer,
        job,
      })),
      null,
      1,
    ),
  );
});

describe('orders rung up on the till', () => {
  async function ringUp(dto: OrderDto) {
    const { result } = renderHook(() => useStationPrinting({ settings }), { wrapper: wrapper() });
    await act(async () => {
      await result.current.printNewOrder(dto, null);
    });
    return result;
  }

  it('dine-in: each kitchen station gets its own items, the Cashier the full receipt', async () => {
    scenario = 'pos-dine-in';
    const dto = order(
      'pos-1',
      101,
      [
        line('Margherita', 1, 230, { sizeName: 'L', specialInstructions: 'Well done' }),
        line('Buffalo Wings', 2, 180),
        line('V-Cola', 2, 35),
      ],
      { type: 'DINE_IN', tableNumber: '4' },
    );
    await ringUp(dto);
    expect(sentTo(101)).toEqual(['Cashier', 'Kitchen', 'Pizza Line']);
    const html = (printer: string) =>
      ticketsFor(101).find((entry) => entry.printer === printer)!.job.html;
    expect(html('Pizza Line')).toContain('Margherita');
    expect(html('Pizza Line')).toContain('V-Cola'); // Refreshing Beverages: both stations
    expect(html('Pizza Line')).not.toContain('Buffalo Wings');
    expect(html('Pizza Line')).not.toContain('EGP');
    expect(html('Kitchen')).toContain('Buffalo Wings');
    expect(html('Kitchen')).toContain('V-Cola');
    expect(html('Kitchen')).not.toContain('Margherita');
    expect(html('Cashier')).toContain('Margherita');
    expect(html('Cashier')).toContain('Buffalo Wings');
    expect(html('Cashier')).toContain('EGP');
    expect(html('Cashier')).toContain('<img');
    expect(
      printTicket.mock.calls.every(([job]) => job.paperWidthMm === 80 && job.copies === 1),
    ).toBe(true);
  });

  it('takeaway with pizza only: the upstairs kitchen gets nothing', async () => {
    scenario = 'pos-takeaway-pizza-only';
    await ringUp(order('pos-2', 102, [line('Pepperoni', 2, 250), line('Steak Calzone', 1, 210)]));
    expect(sentTo(102)).toEqual(['Cashier', 'Pizza Line']);
  });

  it('delivery rung up on the till: kitchen tickets and the receipt with the address', async () => {
    scenario = 'pos-delivery';
    await ringUp(
      order('pos-3', 103, [line('Chicken Tenders (5 pcs)', 1, 160), line('French Fries', 1, 60)], {
        type: 'DELIVERY',
        customerName: 'Mona',
        customerPhone: '01012345678',
        customerAddress: 'Rehab 2, Group 98, Building 12',
        deliveryFee: '25.00',
      }),
    );
    expect(sentTo(103)).toEqual(['Cashier', 'Kitchen']);
    expect(ticketsFor(103).find((entry) => entry.printer === 'Cashier')!.job.html).toContain(
      'Group 98',
    );
  });

  it('a large order prints whole on every station (long receipt)', async () => {
    scenario = 'pos-large';
    const names = Object.keys(live.items);
    const lines = Array.from({ length: 24 }, (_, index) =>
      line(names[index % names.length]!, 1 + (index % 3), 50 + index * 5, {
        specialInstructions: index % 5 === 0 ? 'No onions please' : null,
      }),
    );
    await ringUp(
      order('pos-4', 104, lines, { type: 'DINE_IN', tableNumber: '12', notes: 'Birthday table' }),
    );
    expect(sentTo(104)).toEqual(['Cashier', 'Kitchen', 'Pizza Line']);
  });

  it('ringing up the same order twice prints it once', async () => {
    scenario = 'pos-repeat';
    const dto = order('pos-5', 105, [line('Margherita', 1, 230)]);
    await ringUp(dto);
    await ringUp(dto);
    expect(sentTo(105)).toEqual(['Cashier', 'Pizza Line']);
  });
});

describe('website orders printed by the till', () => {
  const website = (
    id: string,
    shortNumber: number,
    items: OrderDto['items'],
    extra: Partial<OrderDto>,
  ) =>
    order(id, shortNumber, items, {
      channel: 'ONLINE',
      status: 'pending',
      cashierName: 'Online store',
      customerName: 'Website customer',
      customerPhone: '01098765432',
      ...extra,
    });

  it('prints takeaway and delivery once each, a card order once paid, and never again', async () => {
    scenario = 'website';
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const today = new Date().toLocaleDateString('en-CA');
    window.localStorage.setItem(
      'corner-website-orders-printed',
      JSON.stringify({ day: today, handled: [] }),
    );

    const takeaway = website(
      'web-1',
      201,
      [line('Pepperoni', 2, 250), line('Cheese Cake', 1, 95)],
      {
        type: 'TAKEAWAY',
        isCod: true,
        paymentStatus: 'UNPAID',
        payments: [],
      },
    );
    const delivery = website(
      'web-2',
      202,
      [line('Corner Pizza Special', 1, 320), line('Buffalo Wings', 1, 180), line('V-Cola', 2, 35)],
      {
        type: 'DELIVERY',
        isCod: true,
        paymentStatus: 'UNPAID',
        payments: [],
        customerAddress: 'Rehab 2, Group 112, Building 7, Apt 3',
        deliveryFee: '25.00',
      },
    );
    const card = website('web-3', 203, [line('Italian Hoagie', 1, 190)], {
      type: 'DELIVERY',
      paymentMethod: 'CARD',
      paymentStatus: 'PENDING_PAYMENT',
      customerAddress: 'Rehab 1, Group 5',
      payments: [],
    });
    const failed = website('web-4', 204, [line('Margherita', 1, 230)], {
      paymentMethod: 'CARD',
      paymentStatus: 'PAYMENT_FAILED',
    });
    const cancelled = website('web-5', 205, [line('Margherita', 1, 230)], { status: 'cancelled' });
    const posOrder = order('pos-9', 209, [line('Margherita', 1, 230)]);

    let list: OrderDto[] = [takeaway, delivery, card, failed, cancelled, posOrder].filter(
      (entry) => entry.channel === 'ONLINE',
    );
    apiMock.ordersList.mockImplementation(async () => ({
      items: list,
      total: list.length,
      page: 1,
      pageSize: 50,
    }));

    const view = render(<WebsiteOrderPrinter />, { wrapper: wrapper() });
    const poll = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
    };
    await poll();
    await vi.waitFor(() => expect(sentTo(202)).toHaveLength(3));
    expect(sentTo(201)).toEqual(['Cashier', 'Kitchen', 'Pizza Line']); // Cheese Cake: both stations
    expect(sentTo(202)).toEqual(['Cashier', 'Kitchen', 'Pizza Line']);
    expect(sentTo(203)).toEqual([]); // card payment not through yet
    expect(sentTo(204)).toEqual([]);
    expect(sentTo(205)).toEqual([]);

    // The payment goes through; later polls see the same orders again.
    list = list.map((entry) =>
      entry.id === 'web-3' ? { ...entry, paymentStatus: 'PAID_ONLINE' } : entry,
    );
    await poll();
    await vi.waitFor(() => expect(sentTo(203)).toEqual(['Cashier', 'Pizza Line']));
    await poll();
    await poll();

    // The till app restarts: nothing prints twice.
    view.unmount();
    resetPrintCaches();
    render(<WebsiteOrderPrinter />, { wrapper: wrapper() });
    await poll();
    await poll();

    for (const number of [201, 202, 203]) {
      const printers = sentTo(number);
      expect(new Set(printers).size).toBe(printers.length);
    }
    expect(ticketsFor(201)).toHaveLength(3);
    expect(ticketsFor(202)).toHaveLength(3);
    expect(ticketsFor(203)).toHaveLength(2);
    const deliveryReceipt = ticketsFor(202).find((entry) => entry.printer === 'Cashier')!.job.html;
    // A long address wraps on the receipt instead of running off the paper.
    expect(deliveryReceipt).toContain('class="r w">Rehab 2, Group 112, Building 7, Apt 3<');
    expect(deliveryReceipt).toContain('EGP 595.00');
  });

  it('a kitchen screen (no receipt printing) never prints website orders', async () => {
    scenario = 'website-kds';
    saveDeviceConfig(presetFor('KDS'));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    apiMock.ordersList.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 });
    render(<WebsiteOrderPrinter />, { wrapper: wrapper() });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
    });
    expect(apiMock.ordersList).not.toHaveBeenCalled();
  });
});
