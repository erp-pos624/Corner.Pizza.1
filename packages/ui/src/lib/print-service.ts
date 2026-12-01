/**
 * Routes print jobs to the station printers configured in the dashboard.
 *
 * A job (customer receipt, kitchen ticket, dispatch slip, Z-report) goes to
 * every active printer whose role matches, whose channel rule allows the
 * order, and — for category printers — that has at least one matching line.
 * The desktop app renders each ticket to a bitmap and sends it as raw ESC/POS,
 * either through the Windows print queue of an installed printer (no driver
 * rendering) or straight to a LAN printer on port 9100. Anything else falls
 * back to the system print dialog.
 */
import type {
  LocalPrinterInfo,
  OrderDto,
  PrintLogEntry,
  PrintResult,
  PrinterCheckResult,
  PrinterDto,
  PrinterRole,
  PrinterTarget,
  SettingsDto,
  ShiftDto,
} from '@posshope/shared';
import { CORNER_LOGO_DATA_URL } from '../assets/corner-logo-data';
import { translate } from '../i18n/dictionaries';
import { api } from './api';
import { getBridge, hasBridge } from './bridge';
import {
  displayOrderNumber,
  formatDateTime,
  formatMoney,
  orderChannelLabel,
  orderTypeLabel,
  paymentMethodLabel,
} from './format';
import { getActiveLanguage } from './language';
import {
  buildReceipt,
  linesFor,
  receiptToHtml,
  type PrintableOrder,
  type ReceiptBlock,
  type ReceiptKind,
  type ReceiptLabels,
  type StoreInfo,
} from './receipt';

export type PrintJobKind = 'CUSTOMER_RECEIPT' | 'KITCHEN' | 'DELIVERY_DISPATCH' | 'SHIFT_Z_REPORT';

const ROLES_FOR_JOB: Record<PrintJobKind, readonly PrinterRole[]> = {
  CUSTOMER_RECEIPT: ['CUSTOMER_RECEIPT'],
  KITCHEN: ['KITCHEN_ALL', 'KITCHEN_BY_CATEGORY'],
  DELIVERY_DISPATCH: ['DELIVERY_DISPATCH'],
  SHIFT_Z_REPORT: ['SHIFT_Z_REPORT'],
};

const KIND_FOR_JOB: Record<Exclude<PrintJobKind, 'SHIFT_Z_REPORT'>, ReceiptKind> = {
  CUSTOMER_RECEIPT: 'CUSTOMER',
  KITCHEN: 'KITCHEN',
  DELIVERY_DISPATCH: 'DISPATCH',
};

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

function t(key: string, vars?: Record<string, string | number>): string {
  return translate(getActiveLanguage(), key as never, vars);
}

export function receiptLabels(taxRate: string | null): ReceiptLabels {
  const rate = Number(taxRate ?? 0).toFixed(2);
  return {
    receipt: t('invoices.receipt.customer'),
    kitchenTicket: t('invoices.document.kitchenCopy'),
    dispatchTicket: t('invoices.receipt.dispatch'),
    order: t('invoices.document.order'),
    invoice: t('invoices.document.invoice'),
    date: t('invoices.document.date'),
    type: t('invoices.document.service'),
    channel: t('invoices.receipt.channel'),
    table: t('invoices.receipt.table'),
    cashier: t('invoices.document.cashier'),
    customer: t('invoices.document.guest'),
    phone: t('invoices.document.phone'),
    address: t('invoices.document.address'),
    notes: t('invoices.document.notes'),
    subtotal: t('invoices.document.subtotal'),
    discount: t('invoices.document.discount'),
    tax: t('invoices.document.tax', { rate }),
    taxIncluded: t('invoices.document.taxIncluded', { rate }),
    delivery: t('invoices.document.delivery'),
    total: t('invoices.document.total'),
    change: t('invoices.document.change'),
    extra: t('invoices.receipt.extra'),
    orderTypeLabel,
    channelLabel: orderChannelLabel,
    paymentLabel: (method) => paymentMethodLabel(method as never),
    formatMoney: (value) => formatMoney(value),
    formatDateTime: (iso) => formatDateTime(iso),
  };
}

export function storeInfo(settings: SettingsDto | null | undefined): StoreInfo {
  return {
    name: settings?.name ?? 'Corner Pizza',
    address: settings?.receiptAddress || settings?.address || null,
    phone: settings?.phone ?? null,
    website: settings?.website || null,
    logoDataUrl: CORNER_LOGO_DATA_URL,
  };
}

export function printableFromOrder(
  order: OrderDto,
  categoryOf: (menuItemId: string) => string | null = () => null,
  taxRate: string | null = null,
): PrintableOrder {
  return {
    orderNumber: displayOrderNumber(order),
    invoiceNumber: order.invoice?.invoiceNumber ?? null,
    createdAt: order.createdAt,
    type: order.type,
    channel: order.channel,
    externalRef: order.externalRef ?? null,
    tableNumber: order.tableNumber,
    cashierName: order.cashierName,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customerAddress: order.customerAddress,
    notes: order.notes,
    lines: order.items.map((item) => ({
      name: item.name,
      sizeName: item.sizeName,
      quantity: item.quantity,
      toppings: item.toppings.map((topping) => topping.name),
      note: item.specialInstructions,
      lineTotal: item.lineTotal,
      categoryId: item.categoryId ?? categoryOf(item.menuItemId),
    })),
    subtotal: order.subtotal,
    discount: order.discount,
    discountLabel: order.discountLabel,
    tax: order.tax,
    taxIncluded: order.taxIncluded,
    taxRate,
    deliveryFee: order.deliveryFee,
    total: order.total,
    payments: order.payments.map((payment) => ({ method: payment.method, amount: payment.amount })),
    changeDue: order.changeDue,
    paymentNote: order.isCod && order.paymentStatus === 'UNPAID' ? t('invoices.receipt.cod') : null,
  };
}

export function sampleOrder(): PrintableOrder {
  return {
    orderNumber: '10042',
    invoiceNumber: 'INV-2026-001042',
    createdAt: new Date().toISOString(),
    type: 'TAKEAWAY',
    channel: 'TALABAT',
    externalRef: '123456789',
    tableNumber: null,
    cashierName: 'Cashier',
    customerName: 'Test Customer',
    customerPhone: '01000000000',
    customerAddress: 'Rehab 2, Group 123',
    notes: 'Test print — no charge',
    lines: [
      { name: 'Margherita', sizeName: 'M', quantity: 1, toppings: ['Mushrooms', 'Olives'], note: 'Well done', lineTotal: '210.00', categoryId: null },
      { name: 'BBQ Wings', sizeName: '6pc', quantity: 2, toppings: [], note: null, lineTotal: '280.00', categoryId: null },
      { name: 'V-Cola', sizeName: null, quantity: 1, toppings: [], note: null, lineTotal: '40.00', categoryId: null },
    ],
    subtotal: '530.00',
    discount: '0.00',
    discountLabel: null,
    tax: '65.09',
    taxIncluded: '65.09',
    taxRate: '14.00',
    deliveryFee: '0.00',
    total: '530.00',
    payments: [{ method: 'WALLET', amount: '530.00' }],
    changeDue: '0.00',
    paymentNote: null,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * The order lines a printer prints. A category station prints only the lines
 * whose category is assigned to it, and nothing at all when it has no
 * categories (it used to print every line then). Every other printer prints
 * the whole order.
 */
export function stationLines(printer: PrinterDto, order: PrintableOrder): PrintableOrder['lines'] {
  if (printer.role !== 'KITCHEN_BY_CATEGORY') return order.lines;
  if (printer.categoryIds.length === 0) return [];
  return linesFor(order, printer.categoryIds);
}

export function blocksFor(
  printer: PrinterDto,
  kind: ReceiptKind,
  order: PrintableOrder,
  settings: SettingsDto | null | undefined,
): ReceiptBlock[] {
  return buildReceipt({
    kind,
    order: { ...order, lines: stationLines(printer, order) },
    store: storeInfo(settings),
    template: printer.template,
    labels: receiptLabels(order.taxRate ?? settings?.taxRate ?? null),
  });
}

export function zReportBlocks(shift: ShiftDto, settings: SettingsDto | null | undefined): ReceiptBlock[] {
  const totals = shift.totals;
  const money = (value: string | null): string => (value == null ? '—' : formatMoney(value));
  const row = (left: string, right: string, bold = false): ReceiptBlock => ({ kind: 'row', left, right, bold });
  return [
    { kind: 'text', text: storeInfo(settings).name, align: 'center', bold: true, size: 'lg' },
    { kind: 'text', text: t('invoices.receipt.zReport'), align: 'center', bold: true, size: 'md' },
    { kind: 'text', text: `${shift.shiftNumber} · ${shift.branchName}`, align: 'center', size: 'sm' },
    { kind: 'text', text: `${formatDateTime(shift.openedAt)} → ${shift.closedAt ? formatDateTime(shift.closedAt) : '—'}`, align: 'center', size: 'sm' },
    { kind: 'divider' },
    row(t('shifts.totals.orders'), String(totals.ordersCount)),
    row(t('shifts.totals.grossSales'), money(totals.grossSales), true),
    row(t('shifts.totals.cashPayments'), money(totals.cashPayments)),
    row(t('shifts.totals.cardPayments'), money(totals.cardPayments)),
    row(t('shifts.totals.walletPayments'), money(totals.walletPayments)),
    row(t('shifts.totals.discounts'), money(totals.discounts)),
    row(t('shifts.totals.tax'), money(totals.tax)),
    row(t('shifts.totals.refunds'), money(totals.refundsTotal)),
    { kind: 'divider' },
    row(t('shifts.totals.openingFloat'), money(totals.openingFloat)),
    row(t('shifts.totals.expectedCash'), money(totals.expectedCash), true),
    row(t('shifts.totals.countedCash'), money(totals.countedCash)),
    row(t('shifts.totals.variance'), money(totals.variance), true),
  ];
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export interface DispatchResult {
  /** Printers that received the job. */
  sent: string[];
  failed: Array<{ printer: string; error: string }>;
  /** Printers this computer cannot reach (e.g. a Windows printer installed elsewhere). */
  skipped: Array<{ printer: string; reason: string }>;
  /** Printers that took the job but report a problem (offline, out of paper...). */
  warnings: Array<{ printer: string; warning: string }>;
  /**
   * Kitchen jobs: order lines no active kitchen printer covers (their category
   * is not assigned to any station), so they would never reach the kitchen.
   */
  unrouted: string[];
  /** True when no configured printer could take the job. */
  noRoute: boolean;
}

function printingBridge() {
  return hasBridge() ? (getBridge().printing ?? null) : null;
}

/**
 * Prints an HTML document through a hidden iframe (browser, or no silent
 * route). With a paper width, the page is sized to the content so the dialog
 * shows a single receipt-length page instead of splitting it into several.
 */
export function printHtmlWithDialog(html: string, paperWidthMm?: number): Promise<void> {
  return new Promise((resolve) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.position = 'fixed';
    frame.style.width = '0';
    frame.style.height = '0';
    frame.style.border = '0';
    frame.srcdoc = html;
    frame.onload = () => {
      try {
        const doc = frame.contentDocument;
        if (paperWidthMm && doc) {
          const heightMm = Math.ceil((doc.documentElement.scrollHeight * 25.4) / 96) + 2;
          const style = doc.createElement('style');
          style.textContent = `@page { size: ${paperWidthMm}mm ${heightMm}mm; margin: 0; }`;
          doc.head.appendChild(style);
        }
        frame.contentWindow?.focus();
        frame.contentWindow?.print();
      } finally {
        window.setTimeout(() => {
          frame.remove();
          resolve();
        }, 1000);
      }
    };
    document.body.appendChild(frame);
  });
}

type SendOutcome =
  | { ok: true; warning?: string }
  | { ok: false; error: string }
  | { ok: false; skipped: string };

/**
 * Where the desktop app sends a station's tickets, or why it can't: a Windows
 * printer is addressed by its exact installed name, a LAN printer by its IP
 * address and port.
 */
export function printerTarget(printer: PrinterDto): { target: PrinterTarget } | { missing: string } {
  if (printer.connection === 'NETWORK') {
    const host = printer.host?.trim();
    if (!host) return { missing: 'No printer IP address is set' };
    return { target: { kind: 'network', host, port: printer.port || 9100 } };
  }
  const deviceName = printer.deviceName?.trim();
  if (!deviceName) return { missing: 'No Windows printer name is set' };
  return { target: { kind: 'windows', deviceName } };
}

/**
 * Hands one ticket to the desktop app's print manager, which queues it for
 * its physical printer, renders it once, sends every copy as raw ESC/POS and
 * reports one PrintResult. A printer that is not installed on this computer
 * is skipped, not failed: another computer at the restaurant may print it.
 */
async function sendToPrinter(printer: PrinterDto, blocks: ReceiptBlock[]): Promise<SendOutcome> {
  const bridge = printingBridge();
  if (!bridge) return { ok: false, skipped: 'This screen cannot print silently' };
  const route = printerTarget(printer);
  if ('missing' in route) return { ok: false, skipped: route.missing };
  const result: PrintResult = await bridge.printTicket({
    target: route.target,
    html: receiptToHtml(blocks, printer.paperWidth, printer.template.fontScale),
    paperWidthMm: printer.paperWidth,
    copies: printer.copies,
  });
  if (result.ok) return result.warning ? { ok: true, warning: result.warning } : { ok: true };
  if (result.code === 'NOT_INSTALLED' || result.code === 'UNAVAILABLE') return { ok: false, skipped: result.error };
  return { ok: false, error: result.error };
}

export interface StationCheck {
  printer: PrinterDto;
  state: 'ready' | 'warning' | 'error' | 'not-configured' | 'unsupported';
  summary: string;
  details: string[];
}

/**
 * Asks the desktop app for the live state of every configured printer: the
 * Windows queue (installed? offline? jobs stuck?) or the LAN printer itself
 * (reachable? cover open? paper out?). Read-only: prints nothing.
 */
export async function checkStations(printers: readonly PrinterDto[]): Promise<StationCheck[]> {
  const bridge = printingBridge();
  const routed: Array<{ printer: PrinterDto; target: PrinterTarget }> = [];
  const results = new Map<string, StationCheck>();
  for (const printer of printers) {
    const route = printerTarget(printer);
    if ('missing' in route) {
      results.set(printer.id, { printer, state: 'not-configured', summary: route.missing, details: [] });
    } else if (!bridge) {
      results.set(printer.id, {
        printer,
        state: 'unsupported',
        summary: 'Open the Corner POS desktop app on the till to check this printer',
        details: [],
      });
    } else {
      routed.push({ printer, target: route.target });
    }
  }
  if (bridge && routed.length > 0) {
    let checks: PrinterCheckResult[];
    try {
      checks = await bridge.checkPrinters(routed.map((entry) => entry.target));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      checks = routed.map(() => ({ target: '', state: 'error' as const, summary: message, details: [] }));
    }
    routed.forEach((entry, index) => {
      const check = checks[index];
      results.set(entry.printer.id, {
        printer: entry.printer,
        state: check?.state ?? 'error',
        summary: check?.summary ?? 'No answer from the print service',
        details: check?.details ?? [],
      });
    });
  }
  return printers.map((printer) => results.get(printer.id)!);
}

/** Test hook: forget which orders were already printed. */
export function resetPrintCaches(): void {
  recentJobs.clear();
}

/** Why a configured printer does not take part in a print run. */
export type NotNeededReason =
  /** Category station: none of the order's items belong to its categories. */
  | 'NO_MATCHING_ITEMS'
  /** The printer is limited to other order channels (POS, website, Talabat). */
  | 'OTHER_CHANNEL'
  /** Switched off in the dashboard. */
  | 'INACTIVE';

export interface PlannedTicket {
  job: PrintJobKind;
  printer: PrinterDto;
  blocks: ReceiptBlock[];
  /** Names of the order lines on this ticket (empty for reports). */
  items: string[];
}

export interface PrintPlan {
  tickets: PlannedTicket[];
  notNeeded: Array<{ job: PrintJobKind; printer: PrinterDto; reason: NotNeededReason }>;
}

/**
 * Decides, for every job and every configured printer, whether the printer
 * prints and exactly what. The single routing rule for live printing and the
 * dashboard's all-printers test:
 * - only printers whose role takes the job, that are active and that accept
 *   the order's channel;
 * - a category station prints only when at least one item matches its
 *   categories, and then only those items, so it never feeds an empty slip;
 * - receipt, dispatch and "all items" printers get the whole order.
 */
export function planPrintRun(
  jobs: readonly PrintJob[],
  printers: readonly PrinterDto[],
  settings: SettingsDto | null | undefined,
): PrintPlan {
  const plan: PrintPlan = { tickets: [], notNeeded: [] };
  for (const { job, order, shift } of jobs) {
    for (const printer of printers) {
      if (!ROLES_FOR_JOB[job].includes(printer.role)) continue;
      if (!printer.isActive) {
        plan.notNeeded.push({ job, printer, reason: 'INACTIVE' });
        continue;
      }
      if (job === 'SHIFT_Z_REPORT') {
        if (shift) plan.tickets.push({ job, printer, blocks: zReportBlocks(shift, settings), items: [] });
        continue;
      }
      if (!order) continue;
      if (printer.channels.length > 0 && !printer.channels.includes(order.channel)) {
        plan.notNeeded.push({ job, printer, reason: 'OTHER_CHANNEL' });
        continue;
      }
      const lines = stationLines(printer, order);
      if (lines.length === 0) {
        plan.notNeeded.push({ job, printer, reason: 'NO_MATCHING_ITEMS' });
        continue;
      }
      plan.tickets.push({
        job,
        printer,
        blocks: blocksFor(printer, KIND_FOR_JOB[job], order, settings),
        items: lines.map((line) => (line.quantity > 1 ? `${line.quantity}× ${line.name}` : line.name)),
      });
    }
  }
  return plan;
}

/** The printers that print `job` for `order`. */
export function printersForJob(
  job: PrintJobKind,
  printers: readonly PrinterDto[],
  order: PrintableOrder | null,
): PrinterDto[] {
  return planPrintRun([{ job, order: order ?? undefined }], printers, null).tickets.map(
    (ticket) => ticket.printer,
  );
}

/**
 * The jobs a new order prints: kitchen tickets for the stations, the customer
 * receipt, and the delivery dispatch slip for deliveries. Used by the till
 * for its own orders and for website orders, and by the all-printers test.
 */
export function jobsForOrder(
  order: PrintableOrder,
  options: { kitchen: boolean; receipts: boolean; kitchenOrder?: PrintableOrder },
): PrintJob[] {
  const jobs: PrintJob[] = [];
  if (options.kitchen) jobs.push({ job: 'KITCHEN', order: options.kitchenOrder ?? order });
  if (options.receipts) {
    jobs.push({ job: 'CUSTOMER_RECEIPT', order });
    if (order.type === 'DELIVERY') jobs.push({ job: 'DELIVERY_DISPATCH', order });
  }
  return jobs;
}

/**
 * Lines of a kitchen order that no active kitchen printer would print: no
 * "all items" printer takes the order and the line's category is not assigned
 * to any category printer.
 */
export function unroutedKitchenLines(
  printers: readonly PrinterDto[],
  order: PrintableOrder,
): PrintableOrder['lines'] {
  const stations = printers.filter(
    (printer) =>
      printer.isActive &&
      ROLES_FOR_JOB.KITCHEN.includes(printer.role) &&
      (printer.channels.length === 0 || printer.channels.includes(order.channel)),
  );
  if (stations.length === 0) return [];
  if (stations.some((printer) => printer.role === 'KITCHEN_ALL')) return [];
  const covered = new Set(stations.flatMap((printer) => printer.categoryIds));
  return order.lines.filter((line) => !line.categoryId || !covered.has(line.categoryId));
}

export interface PrintJob {
  job: PrintJobKind;
  order?: PrintableOrder;
  shift?: ShiftDto;
}

/**
 * Jobs already sent, keyed `dedupeKey|job|printerId`, so a double click, a
 * re-render or a retry of the same order never feeds a second sheet.
 */
const DEDUPE_MS = 120_000;
/**
 * Tickets of the last two minutes, keyed by run (order), job and printer, with
 * the outcome of the one attempt that printed them. A second dispatch of the
 * same run (the till and the kitchen screen on one computer, a double click)
 * shares that attempt instead of printing again, and reports its real outcome,
 * not "printed" while the first attempt may still fail. A ticket that failed
 * or was skipped is released at once so it can be printed again.
 */
const recentJobs = new Map<string, { at: number; outcome: Promise<SendOutcome> }>();

function sendOnce(key: string | null, send: () => Promise<SendOutcome>): Promise<SendOutcome> {
  if (!key) return send();
  const now = Date.now();
  for (const [entry, value] of recentJobs) if (now - value.at > DEDUPE_MS) recentJobs.delete(entry);
  const existing = recentJobs.get(key);
  if (existing) return existing.outcome;
  const outcome = send().then(
    (result) => {
      if (!result.ok) recentJobs.delete(key);
      return result;
    },
    (error: unknown) => {
      recentJobs.delete(key);
      throw error;
    },
  );
  recentJobs.set(key, { at: now, outcome });
  return outcome;
}

/**
 * Sends every job to every matching printer (see planPrintRun). Each printer
 * gets blocks built from its own saved template and, for category printers,
 * only its own categories' lines. All tickets go to the desktop app at once;
 * its print manager keeps one queue per printer and hands Windows tickets to
 * the spooler one at a time (simultaneous hand-offs dropped tickets in 0.2.0).
 * Printer settings are only read, never changed.
 */
export async function dispatchJobs(params: {
  jobs: readonly PrintJob[];
  printers: readonly PrinterDto[];
  settings: SettingsDto | null | undefined;
  /** Identifies this print run (e.g. the order id); omit for manual reprints. */
  dedupeKey?: string;
}): Promise<Map<PrintJobKind, DispatchResult>> {
  const { jobs, printers, settings, dedupeKey } = params;
  const results = new Map<PrintJobKind, DispatchResult>();
  const tasks: Array<{ job: PrintJobKind; printer: PrinterDto; blocks: ReceiptBlock[] }> = [];

  for (const { job, order } of jobs) {
    results.set(job, {
      sent: [],
      failed: [],
      skipped: [],
      warnings: [],
      unrouted: job === 'KITCHEN' && order ? unroutedKitchenLines(printers, order).map((line) => line.name) : [],
      noRoute: false,
    });
  }
  for (const ticket of planPrintRun(jobs, printers, settings).tickets) {
    const { job, printer, blocks } = ticket;
    if (blocks.length > 0) tasks.push({ job, printer, blocks });
  }

  if (tasks.length > 0) {
    // Every ticket is handed over at once; the desktop app queues each one for
    // its own printer.
    const outcomes = await Promise.allSettled(
      tasks.map((task) =>
        sendOnce(dedupeKey ? `${dedupeKey}|${task.job}|${task.printer.id}` : null, () =>
          sendToPrinter(task.printer, task.blocks),
        ),
      ),
    );
    outcomes.forEach((outcome, index) => {
      const { job, printer } = tasks[index]!;
      const result = results.get(job)!;
      if (outcome.status === 'rejected') {
        const error = outcome.reason instanceof Error ? outcome.reason.message : 'Printing failed';
        result.failed.push({ printer: printer.name, error });
      } else if (outcome.value.ok) {
        result.sent.push(printer.name);
        if (outcome.value.warning) result.warnings.push({ printer: printer.name, warning: outcome.value.warning });
      } else if ('skipped' in outcome.value) {
        result.skipped.push({ printer: printer.name, reason: outcome.value.skipped });
      } else {
        result.failed.push({ printer: printer.name, error: outcome.value.error });
      }
    });
  }

  for (const result of results.values()) {
    result.noRoute = result.sent.length === 0 && result.failed.length === 0;
  }
  return results;
}

export async function dispatchPrint(params: {
  job: PrintJobKind;
  printers: readonly PrinterDto[];
  settings: SettingsDto | null | undefined;
  order?: PrintableOrder;
  shift?: ShiftDto;
  dedupeKey?: string;
}): Promise<DispatchResult> {
  const { job, order, shift, ...rest } = params;
  const results = await dispatchJobs({ ...rest, jobs: [{ job, order, shift }] });
  return results.get(job)!;
}

/** One printer, sample order: the dashboard's "Test print" button. */
export async function testPrint(
  printer: PrinterDto,
  settings: SettingsDto | null | undefined,
): Promise<{ ok: boolean; error?: string; usedDialog?: boolean }> {
  const kind: ReceiptKind = printer.role.startsWith('KITCHEN')
    ? 'KITCHEN'
    : printer.role === 'DELIVERY_DISPATCH'
      ? 'DISPATCH'
      : 'CUSTOMER';
  const blocks = blocksFor({ ...printer, role: printer.role === 'KITCHEN_BY_CATEGORY' ? 'KITCHEN_ALL' : printer.role }, kind, sampleOrder(), settings);
  const outcome = await sendToPrinter(printer, blocks);
  if (outcome.ok) return { ok: true };
  if ('skipped' in outcome) {
    // Not reachable silently from here (browser, or printer on another PC).
    await printHtmlWithDialog(
      receiptToHtml(blocks, printer.paperWidth, printer.template.fontScale),
      printer.paperWidth,
    );
    return { ok: true, usedDialog: true };
  }
  return { ok: false, error: outcome.error };
}

export function previewHtml(
  printer: PrinterDto,
  settings: SettingsDto | null | undefined,
): string {
  const kind: ReceiptKind = printer.role.startsWith('KITCHEN')
    ? 'KITCHEN'
    : printer.role === 'DELIVERY_DISPATCH'
      ? 'DISPATCH'
      : 'CUSTOMER';
  const blocks = blocksFor({ ...printer, role: printer.role === 'KITCHEN_BY_CATEGORY' ? 'KITCHEN_ALL' : printer.role }, kind, sampleOrder(), settings);
  return receiptToHtml(blocks, printer.paperWidth, printer.template.fontScale);
}

export async function listLocalPrinters(): Promise<string[]> {
  const bridge = printingBridge();
  if (!bridge) return [];
  try {
    return (await bridge.listPrinters()).map((printer) => printer.name);
  } catch {
    return [];
  }
}

/** Windows printers on this computer with any problem Windows reports. */
export async function localPrinterDetails(): Promise<LocalPrinterInfo[]> {
  const bridge = printingBridge();
  if (!bridge) return [];
  try {
    return await bridge.listPrinters();
  } catch {
    return [];
  }
}

/**
 * Opens the folder with this computer's print logs (print-log.jsonl and
 * print-agent.log, every step of the Windows print agents). False when the
 * app is too old or this is the browser.
 */
export function canOpenPrintLogs(): boolean {
  return Boolean(printingBridge()?.openLogs);
}

export async function openPrintLogs(): Promise<{ ok: boolean; error?: string }> {
  const bridge = printingBridge();
  if (!bridge?.openLogs) return { ok: false };
  try {
    return await bridge.openLogs();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Recent print jobs on this computer, newest first (empty in the browser). */
export async function recentPrintJobs(): Promise<PrintLogEntry[]> {
  const bridge = printingBridge();
  if (!bridge?.recentJobs) return [];
  try {
    return await bridge.recentJobs();
  } catch {
    return [];
  }
}

export function canPrintSilently(): boolean {
  return printingBridge() !== null;
}

/* ------------------------------------------------------------------------
 * Printing the screen through the system print dialog: the invoice viewer,
 * the KDS ticket button, and the kitchen ticket on a computer without silent
 * station printers. Station tickets never use this route.
 * --------------------------------------------------------------------- */

const ACTIVE_ATTR = 'data-print-active';
const ISOLATED_CLASS = 'print-isolated';
const MM_PER_PX = 25.4 / 96;

/** Page height for a receipt of `heightPx` CSS pixels, with a small tail. */
export function receiptPageHeightMm(heightPx: number): number {
  return Math.max(Math.ceil(heightPx * MM_PER_PX) + 4, 40);
}

/**
 * Prints only `root` through the system print dialog.
 *
 * The app used to print its whole window with everything except the receipt
 * made invisible. Invisible content still takes up space, so a tall screen
 * paginated into several blank pages ("pages 1-4"). Here the rest of the page
 * is removed from layout for the print (see `.print-isolated` in index.css),
 * and for thermal paper the page is sized to the receipt so it comes out as
 * one receipt-length page.
 */
export async function printElement(
  root: HTMLElement | null,
  options: { paperWidthMm?: number } = {},
): Promise<PrintResult> {
  if (!root) return api.print();
  const html = document.documentElement;
  let pageStyle: HTMLStyleElement | null = null;
  let pageSize: { widthMm: number; heightMm: number } | undefined;

  root.setAttribute(ACTIVE_ATTR, '');
  html.classList.add(ISOLATED_CLASS);
  if (options.paperWidthMm) {
    const heightMm = receiptPageHeightMm(root.scrollHeight);
    pageSize = { widthMm: options.paperWidthMm, heightMm };
    pageStyle = document.createElement('style');
    pageStyle.textContent = `@page { size: ${options.paperWidthMm}mm ${heightMm}mm; margin: 0; }`;
    document.head.appendChild(pageStyle);
  }
  try {
    return await api.print(pageSize ? { pageSize } : undefined);
  } finally {
    root.removeAttribute(ACTIVE_ATTR);
    html.classList.remove(ISOLATED_CLASS);
    pageStyle?.remove();
  }
}
