import { describe, expect, it } from 'vitest';
import type { OrderDto } from '@posshope/shared';
import { isPrintableWebsiteOrder, selectWebsiteOrders } from './website-orders';

function order(id: string, overrides: Partial<OrderDto> = {}): OrderDto {
  return {
    id,
    channel: 'ONLINE',
    status: 'pending',
    paymentStatus: 'UNPAID',
    createdAt: `2026-11-30T12:00:0${id.slice(-1)}.000Z`,
    ...overrides,
  } as OrderDto;
}

const TODAY = '2026-11-30';

describe('isPrintableWebsiteOrder', () => {
  it('prints active website orders, including cash on delivery and paid card orders', () => {
    expect(isPrintableWebsiteOrder(order('o1'))).toBe(true);
    expect(
      isPrintableWebsiteOrder(order('o2', { status: 'preparing', paymentStatus: 'PAID_ONLINE' })),
    ).toBe(true);
  });

  it('skips unpaid or failed card payments, finished or cancelled orders, and till orders', () => {
    expect(isPrintableWebsiteOrder(order('o1', { paymentStatus: 'PENDING_PAYMENT' }))).toBe(false);
    expect(isPrintableWebsiteOrder(order('o2', { paymentStatus: 'PAYMENT_FAILED' }))).toBe(false);
    expect(isPrintableWebsiteOrder(order('o3', { status: 'cancelled' }))).toBe(false);
    expect(isPrintableWebsiteOrder(order('o4', { status: 'completed' }))).toBe(false);
    expect(isPrintableWebsiteOrder(order('o5', { channel: 'POS' }))).toBe(false);
  });
});

describe('selectWebsiteOrders', () => {
  it('on the first start only remembers the orders already there', () => {
    const { toPrint, next } = selectWebsiteOrders([order('o1'), order('o2')], null, TODAY);
    expect(toPrint).toEqual([]);
    expect(next).toEqual({ day: TODAY, handled: ['o1', 'o2'] });
  });

  it('prints each new order once, oldest first', () => {
    const state = { day: TODAY, handled: ['o1'] };
    const first = selectWebsiteOrders([order('o3'), order('o2'), order('o1')], state, TODAY);
    expect(first.toPrint.map((entry) => entry.id)).toEqual(['o2', 'o3']);
    const again = selectWebsiteOrders([order('o3'), order('o2'), order('o1')], first.next, TODAY);
    expect(again.toPrint).toEqual([]);
  });

  it('prints a card order once its payment goes through', () => {
    const waiting = selectWebsiteOrders(
      [order('o4', { paymentStatus: 'PENDING_PAYMENT' })],
      { day: TODAY, handled: [] },
      TODAY,
    );
    expect(waiting.toPrint).toEqual([]);
    const paid = selectWebsiteOrders(
      [order('o4', { paymentStatus: 'PAID_ONLINE' })],
      waiting.next,
      TODAY,
    );
    expect(paid.toPrint.map((entry) => entry.id)).toEqual(['o4']);
  });

  it('catches up after a restart the same day, and starts fresh on a new day', () => {
    const saved = { day: TODAY, handled: ['o1'] };
    expect(
      selectWebsiteOrders([order('o1'), order('o2')], saved, TODAY).toPrint.map(
        (entry) => entry.id,
      ),
    ).toEqual(['o2']);
    expect(selectWebsiteOrders([order('o2')], saved, '2026-12-01').toPrint).toEqual([]);
  });
});
