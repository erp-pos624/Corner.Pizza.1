/**
 * The dashboard's "Test service (all printers)": runs the real print service
 * against the restaurant's saved printers, categories and ticket layouts with
 * a test order built from its own menu.
 *
 * Three scenarios: a till (POS) order and a website order that reach every
 * station, and a website order whose items all belong to one station, so the
 * other category stations must stay silent (no blank or empty slip).
 *
 * On the desktop app the tickets are sent through the same dispatch as real
 * orders (one queue per printer, all printers together). A browser cannot
 * print silently or to several printers at once, so there each printer's
 * exact ticket is shown and printed through the print dialog, one by one.
 */
import type { MenuItemDto, PrinterDto, SettingsDto } from '@posshope/shared';
import {
  canPrintSilently,
  dispatchJobs,
  jobsForOrder,
  planPrintRun,
  type NotNeededReason,
  type PrintJob,
  type PrintJobKind,
} from './print-service';
import { receiptToHtml, type PrintableOrder } from './receipt';

export type TestScenarioId = 'POS' | 'ONLINE' | 'ONLINE_ONE_STATION';

export interface TestScenario {
  id: TestScenarioId;
  /** False when the saved setup or menu cannot form this scenario. */
  available: boolean;
  /** Why the scenario is unavailable. */
  unavailableReason?: 'NO_ITEMS' | 'NEEDS_TWO_STATIONS';
  order: PrintableOrder;
  jobs: PrintJob[];
  /** Category stations that must not print for this order. */
  expectSilent: string[];
}

export type TestRowStatus =
  /** Sent to the printer (desktop app). */
  | 'printed'
  /** Sent, but Windows reports a problem (offline, out of paper...). */
  | 'warning'
  /** Not part of this order: no matching items, other channel or switched off. */
  | 'not-needed'
  /** Not reachable from this computer (printer installed elsewhere). */
  | 'skipped'
  | 'failed'
  /** Browser: the ticket is ready to print through the dialog. */
  | 'ready';

export interface TestRow {
  key: string;
  job: PrintJobKind;
  printer: PrinterDto;
  items: string[];
  status: TestRowStatus;
  /** Error, warning, skip or not-needed reason. */
  detail: string | null;
  notNeeded: NotNeededReason | null;
  /** The exact ticket document this printer prints (null when it does not print). */
  html: string | null;
}

export interface TestRun {
  scenario: TestScenarioId;
  rows: TestRow[];
  /** Printers that should have stayed silent but were given a ticket. */
  routingErrors: string[];
  silent: boolean;
}

/** Items on sale, with the price of their default size. */
function sellable(items: readonly MenuItemDto[]): MenuItemDto[] {
  return items.filter((item) => item.isAvailable && !item.isSoldOut);
}

function priced(item: MenuItemDto, quantity: number): PrintableOrder['lines'][number] {
  const size = item.sizes.find((candidate) => candidate.isDefault) ?? item.sizes[0] ?? null;
  const unit = Number(size?.price ?? item.basePrice) || 0;
  return {
    name: item.name,
    sizeName: size?.name ?? null,
    quantity,
    toppings: [],
    note: null,
    lineTotal: (unit * quantity).toFixed(2),
    categoryId: item.categoryId,
  };
}

function testOrder(
  lines: PrintableOrder['lines'],
  channel: 'POS' | 'ONLINE',
  settings: SettingsDto | null | undefined,
): PrintableOrder {
  const total = lines.reduce((sum, line) => sum + (Number(line.lineTotal) || 0), 0);
  const taxRate = settings?.taxRate ?? null;
  const rate = Number(taxRate ?? 0);
  const taxIncluded = rate > 0 ? ((total * rate) / (100 + rate)).toFixed(2) : null;
  const online = channel === 'ONLINE';
  return {
    orderNumber: `TEST-${String(Date.now()).slice(-4)}`,
    invoiceNumber: null,
    createdAt: new Date().toISOString(),
    type: online ? 'DELIVERY' : 'TAKEAWAY',
    channel,
    externalRef: null,
    tableNumber: null,
    cashierName: online ? null : 'Test',
    customerName: online ? 'Test customer' : null,
    customerPhone: online ? '01000000000' : null,
    customerAddress: online ? 'Test address — not a real order' : null,
    notes: 'TEST PRINT — do not prepare',
    lines,
    subtotal: total.toFixed(2),
    discount: '0.00',
    discountLabel: null,
    tax: taxIncluded,
    taxIncluded,
    taxRate,
    deliveryFee: '0.00',
    total: total.toFixed(2),
    payments: [{ method: 'CASH', amount: total.toFixed(2) }],
    changeDue: '0.00',
    paymentNote: online ? 'Test: cash on delivery' : null,
  };
}

/**
 * One available item per category station, preferring a category only that
 * station prints, so the test shows each station receiving its own items.
 */
function itemPerStation(
  stations: readonly PrinterDto[],
  items: readonly MenuItemDto[],
): Map<string, MenuItemDto> {
  const owners = new Map<string, number>();
  for (const station of stations) {
    for (const id of station.categoryIds) owners.set(id, (owners.get(id) ?? 0) + 1);
  }
  const picked = new Map<string, MenuItemDto>();
  for (const station of stations) {
    const mine = items.filter((item) => station.categoryIds.includes(item.categoryId));
    const own = mine.find((item) => owners.get(item.categoryId) === 1) ?? mine[0];
    if (own) picked.set(station.id, own);
  }
  return picked;
}

export function buildTestScenarios(
  printers: readonly PrinterDto[],
  menuItems: readonly MenuItemDto[],
  settings: SettingsDto | null | undefined,
): TestScenario[] {
  const items = sellable(menuItems);
  const stations = printers.filter(
    (printer) =>
      printer.isActive && printer.role === 'KITCHEN_BY_CATEGORY' && printer.categoryIds.length > 0,
  );
  const perStation = itemPerStation(stations, items);
  const everyStation = [
    ...new Map([...perStation.values()].map((item) => [item.id, item])).values(),
  ];
  // No category stations ("all items" printers only): any two items will do.
  const fullItems = everyStation.length > 0 ? everyStation : items.slice(0, 2);
  const fullLines = fullItems.map((item, index) => priced(item, index === 0 ? 2 : 1));
  const forOrder = (order: PrintableOrder): PrintJob[] =>
    jobsForOrder(order, { kitchen: true, receipts: true });

  const scenarios: TestScenario[] = [];
  for (const channel of ['POS', 'ONLINE'] as const) {
    const order = testOrder(fullLines, channel, settings);
    scenarios.push({
      id: channel,
      available: fullLines.length > 0,
      ...(fullLines.length > 0 ? {} : { unavailableReason: 'NO_ITEMS' as const }),
      order,
      jobs: forOrder(order),
      expectSilent: [],
    });
  }

  // A website order for one station only: every other category station whose
  // categories it does not touch must stay silent.
  const target = stations.find((station) => {
    const item = perStation.get(station.id);
    return (
      item &&
      stations.some((other) => other !== station && !other.categoryIds.includes(item.categoryId))
    );
  });
  const targetItem = target ? perStation.get(target.id) : undefined;
  const oneLines = targetItem ? [priced(targetItem, 1)] : [];
  const oneOrder = testOrder(oneLines, 'ONLINE', settings);
  scenarios.push({
    id: 'ONLINE_ONE_STATION',
    available: Boolean(targetItem),
    ...(targetItem
      ? {}
      : {
          unavailableReason:
            stations.length < 2 ? ('NEEDS_TWO_STATIONS' as const) : ('NO_ITEMS' as const),
        }),
    order: oneOrder,
    jobs: forOrder(oneOrder),
    expectSilent: targetItem
      ? stations
          .filter((station) => !station.categoryIds.includes(targetItem.categoryId))
          .map((station) => station.name)
      : [],
  });
  return scenarios;
}

const NOT_NEEDED_TEXT: Record<NotNeededReason, string> = {
  NO_MATCHING_ITEMS: 'No items from its categories in this order',
  OTHER_CHANNEL: 'Set to print other order channels only',
  INACTIVE: 'Switched off',
};

/**
 * Runs a scenario through the print service: plans every printer's ticket,
 * then (desktop app) sends them all together exactly like a real order.
 */
export async function runPrintTest(
  scenario: TestScenario,
  printers: readonly PrinterDto[],
  settings: SettingsDto | null | undefined,
): Promise<TestRun> {
  const plan = planPrintRun(scenario.jobs, printers, settings);
  const silent = canPrintSilently();
  const rows: TestRow[] = [
    ...plan.tickets.map((ticket): TestRow => ({
      key: `${ticket.job}|${ticket.printer.id}`,
      job: ticket.job,
      printer: ticket.printer,
      items: ticket.items,
      status: 'ready',
      detail: null,
      notNeeded: null,
      html: receiptToHtml(
        ticket.blocks,
        ticket.printer.paperWidth,
        ticket.printer.template.fontScale,
      ),
    })),
    ...plan.notNeeded.map((entry): TestRow => ({
      key: `${entry.job}|${entry.printer.id}`,
      job: entry.job,
      printer: entry.printer,
      items: [],
      status: 'not-needed',
      detail: NOT_NEEDED_TEXT[entry.reason],
      notNeeded: entry.reason,
      html: null,
    })),
  ];

  if (silent) {
    // A fresh run id: test tickets are never mistaken for an order already printed.
    const results = await dispatchJobs({
      jobs: scenario.jobs,
      printers,
      settings,
      dedupeKey: `test-${scenario.id}-${Date.now()}`,
    });
    for (const row of rows) {
      if (row.status !== 'ready') continue;
      const result = results.get(row.job);
      const name = row.printer.name;
      const failed = result?.failed.find((entry) => entry.printer === name);
      const skipped = result?.skipped.find((entry) => entry.printer === name);
      const warning = result?.warnings.find((entry) => entry.printer === name);
      if (failed) Object.assign(row, { status: 'failed', detail: failed.error });
      else if (skipped) Object.assign(row, { status: 'skipped', detail: skipped.reason });
      else if (warning) Object.assign(row, { status: 'warning', detail: warning.warning });
      else if (result?.sent.includes(name)) row.status = 'printed';
    }
  }

  const printing = new Set(plan.tickets.map((ticket) => ticket.printer.name));
  return {
    scenario: scenario.id,
    rows,
    routingErrors: scenario.expectSilent.filter((name) => printing.has(name)),
    silent,
  };
}
