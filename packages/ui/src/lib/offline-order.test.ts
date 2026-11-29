import { describe, expect, it } from 'vitest';
import { orderCreateSchema, type OrderCreateInput } from '@posshope/shared';
import { ApiError } from './api';
import {
  buildOfflineOrder,
  isNetworkError,
  offlineBlock,
  OfflineOrderError,
} from './offline-order';
import type { CartLine } from './pos';

const cart: CartLine[] = [
  {
    key: 'l1',
    menuItemId: 'pizza',
    name: 'Pepperoni',
    imageUrl: null,
    sizeId: 'large',
    sizeName: 'L',
    unitPrice: 300,
    taxInclusive: true,
    toppings: [{ id: 'mush', name: 'Mushrooms', price: 10 }],
    quantity: 1,
    specialInstructions: '',
  },
];

const body: Omit<OrderCreateInput, 'idempotencyKey' | 'offline'> = {
  type: 'TAKEAWAY',
  payLater: false,
  isCod: false,
  channel: 'POS',
  items: [{ menuItemId: 'pizza', sizeId: 'large', quantity: 1, toppingIds: ['mush'] }],
  payments: [{ method: 'CASH', amount: '400' }],
};

function draft(overrides: Partial<Parameters<typeof buildOfflineOrder>[0]> = {}) {
  return {
    body,
    idempotencyKey: 'offline-1234-abcd',
    cart,
    categoryOf: () => 'cat-pizza',
    totals: {
      subtotalMinor: 31000,
      discountMinor: 0,
      taxMinor: 3807,
      includedTaxMinor: 3807,
      totalMinor: 31000,
    },
    discountLabel: null,
    cashier: { id: 'u1', name: 'Layla' },
    branchId: 'branch-main',
    shortNumber: 20001,
    capturedAt: new Date('2026-11-28T20:00:00.000Z'),
    ...overrides,
  };
}

describe('offline orders', () => {
  it('builds a body the server accepts, carrying the amounts paid and the leased number', () => {
    const { body: request } = buildOfflineOrder(draft());
    const parsed = orderCreateSchema.safeParse(request);
    expect(parsed.success).toBe(true);
    expect(request.offline).toEqual({
      capturedAt: '2026-11-28T20:00:00.000Z',
      shortNumber: 20001,
      capturedById: 'u1',
      subtotal: '310.00',
      discount: '0.00',
      tax: '38.07',
      taxIncluded: '38.07',
      total: '310.00',
    });
  });

  it('gives the register a printable order: short number, toppings, categories, change', () => {
    const { order } = buildOfflineOrder(draft());
    expect(order.shortNumber).toBe(20001);
    expect(order.items[0]).toMatchObject({
      categoryId: 'cat-pizza',
      lineTotal: '310.00',
      toppings: [expect.objectContaining({ name: 'Mushrooms', price: '10.00' })],
    });
    expect(order.changeDue).toBe('90.00');
    expect(order.offlineCapturedAt).toBe('2026-11-28T20:00:00.000Z');
  });

  it('refuses when the cash given does not cover the total', () => {
    expect(() =>
      buildOfflineOrder(
        draft({ body: { ...body, payments: [{ method: 'CASH', amount: '100' }] } }),
      ),
    ).toThrow(OfflineOrderError);
  });

  it('only allows cash takeaway or dine-in orders without a reserved table or tab', () => {
    const cash = { ...body, idempotencyKey: 'k' } as OrderCreateInput;
    expect(offlineBlock(cash, false)).toBeNull();
    expect(offlineBlock({ ...cash, type: 'DINE_IN', tableNumber: '7' }, false)).toBeNull();
    expect(offlineBlock(cash, true)).toBe('pos.offline.blockedTab');
    expect(offlineBlock({ ...cash, type: 'DELIVERY' }, false)).toBe('pos.offline.blockedDelivery');
    expect(offlineBlock({ ...cash, type: 'DINE_IN', tableId: 't1' }, false)).toBe(
      'pos.offline.blockedTable',
    );
    expect(offlineBlock({ ...cash, payments: [{ method: 'CARD', amount: '310' }] }, false)).toBe(
      'pos.offline.blockedPayment',
    );
  });

  it('treats only unreachable-server errors as offline', () => {
    expect(isNetworkError(new ApiError('down', 'NETWORK_ERROR', 0))).toBe(true);
    expect(isNetworkError(new ApiError('bad', 'VALIDATION_ERROR', 400))).toBe(false);
    expect(isNetworkError(new Error('x'))).toBe(false);
  });
});
