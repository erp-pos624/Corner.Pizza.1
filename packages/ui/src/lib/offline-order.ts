/**
 * Builds a cash order on the till when the server cannot be reached.
 *
 * The register already prices the cart with the server's own tax calculator
 * (`computeOrderTax`), so the totals here are what the server would charge at
 * the prices the till last saw. The result is two things: the `POST /orders`
 * body (with its `offline` block) that the outbox syncs later, and an
 * `OrderDto` the register uses straight away for the success dialog and the
 * station printers.
 */
import type { OrderCreateInput, OrderDto, OrderItemDto, PaymentMethod } from '@posshope/shared';
import { ApiError } from './api';
import { fromMinor, lineTotal, type CartLine } from './pos';

/** True when the request never reached the server (as opposed to a refusal). */
export function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 'NETWORK_ERROR' || error.status === 0);
}

export type OfflineBlock =
  | 'pos.offline.blockedDelivery'
  | 'pos.offline.blockedTab'
  | 'pos.offline.blockedTable'
  | 'pos.offline.blockedPayment';

/** Why this order cannot be taken offline, or null when it can. */
export function offlineBlock(body: OrderCreateInput, onTab: boolean): OfflineBlock | null {
  if (onTab || body.payLater) return 'pos.offline.blockedTab';
  if (body.type === 'DELIVERY' || body.isCod) return 'pos.offline.blockedDelivery';
  // Picking a table from the floor plan reserves it on the server.
  if (body.tableId) return 'pos.offline.blockedTable';
  if (body.payments.length === 0 || body.payments.some((payment) => payment.method !== 'CASH')) {
    return 'pos.offline.blockedPayment';
  }
  return null;
}

export interface OfflineOrderDraft {
  /** The body the register would have sent online (no idempotency key yet). */
  body: Omit<OrderCreateInput, 'idempotencyKey' | 'offline'>;
  idempotencyKey: string;
  cart: readonly CartLine[];
  categoryOf: (menuItemId: string) => string | null;
  totals: {
    subtotalMinor: number;
    discountMinor: number;
    taxMinor: number;
    includedTaxMinor: number;
    totalMinor: number;
  };
  discountLabel: string | null;
  cashier: { id: string; name: string };
  branchId: string;
  shortNumber: number;
  capturedAt: Date;
}

export class OfflineOrderError extends Error {}

export function buildOfflineOrder(draft: OfflineOrderDraft): {
  body: OrderCreateInput;
  order: OrderDto;
} {
  const { totals, capturedAt } = draft;
  const tenderedMinor = draft.body.payments.reduce(
    (sum, payment) => sum + Math.round(Number(payment.amount) * 100),
    0,
  );
  if (tenderedMinor < totals.totalMinor) {
    throw new OfflineOrderError('Cash received is less than the order total');
  }
  const total = fromMinor(totals.totalMinor);
  const iso = capturedAt.toISOString();
  const localId = `offline-${draft.idempotencyKey}`;

  const body: OrderCreateInput = {
    ...draft.body,
    idempotencyKey: draft.idempotencyKey,
    offline: {
      capturedAt: iso,
      shortNumber: draft.shortNumber,
      capturedById: draft.cashier.id,
      subtotal: fromMinor(totals.subtotalMinor),
      discount: fromMinor(totals.discountMinor),
      tax: fromMinor(totals.taxMinor),
      taxIncluded: fromMinor(totals.includedTaxMinor),
      total,
    },
  };

  const items: OrderItemDto[] = draft.cart.map((line, index) => ({
    id: `${localId}-${index}`,
    menuItemId: line.menuItemId,
    categoryId: draft.categoryOf(line.menuItemId),
    name: line.name,
    nameEn: line.name,
    nameAr: null,
    imageUrl: line.imageUrl,
    sizeId: line.sizeId,
    sizeName: line.sizeName,
    sizeNameEn: line.sizeName,
    sizeNameAr: null,
    quantity: line.quantity,
    prepMinutes: 0,
    unitPrice: line.unitPrice.toFixed(2),
    toppingsTotal: line.toppings.reduce((sum, topping) => sum + topping.price, 0).toFixed(2),
    lineTotal: lineTotal(line).toFixed(2),
    taxInclusive: line.taxInclusive,
    unitCost: '0.00',
    specialInstructions: line.specialInstructions || null,
    toppings: line.toppings.map((topping, toppingIndex) => ({
      id: `${localId}-${index}-${toppingIndex}`,
      toppingId: topping.id,
      name: topping.name,
      nameEn: topping.name,
      nameAr: null,
      price: topping.price.toFixed(2),
    })),
  }));

  const order: OrderDto = {
    id: localId,
    orderNumber: String(draft.shortNumber),
    shortNumber: draft.shortNumber,
    offlineCapturedAt: iso,
    needsReview: false,
    syncConflicts: [],
    type: draft.body.type,
    channel: draft.body.channel ?? 'POS',
    status: 'pending',
    branchId: draft.branchId,
    customerId: draft.body.customerId ?? null,
    customerName: draft.body.customerName ?? null,
    customerPhone: draft.body.customerPhone ?? null,
    customerAddress: draft.body.customerAddress ?? null,
    customerLat: null,
    customerLng: null,
    deliveryZoneId: null,
    deliveryZoneName: null,
    tableId: null,
    tableNumber: draft.body.tableNumber ?? null,
    cashierId: draft.cashier.id,
    cashierName: draft.cashier.name,
    shiftId: null,
    deliveryDriverId: null,
    deliveryDriverName: null,
    deliveryStatus: null,
    subtotal: fromMinor(totals.subtotalMinor),
    discount: fromMinor(totals.discountMinor),
    discountLabel: draft.discountLabel,
    discountLabelEn: draft.discountLabel,
    discountLabelAr: null,
    tax: fromMinor(totals.taxMinor),
    taxIncluded: fromMinor(totals.includedTaxMinor),
    deliveryFee: '0.00',
    total,
    amountPaid: fromMinor(tenderedMinor),
    changeDue: fromMinor(tenderedMinor - totals.totalMinor),
    paymentMethod: 'CASH' as PaymentMethod,
    paymentStatus: 'PAID',
    isCod: false,
    refundedTotal: '0.00',
    notes: draft.body.notes ?? null,
    externalRef: draft.body.externalRef ?? null,
    items,
    payments: draft.body.payments.map((payment, index) => ({
      id: `${localId}-pay-${index}`,
      method: payment.method,
      amount: Number(payment.amount).toFixed(2),
      reference: payment.reference ?? null,
      shiftId: null,
      createdAt: iso,
    })),
    refunds: [],
    creditNotes: [],
    invoice: null,
    inventoryDeducted: false,
    createdAt: iso,
    updatedAt: iso,
    completedAt: null,
    settledAt: null,
  };
  return { body, order };
}
