import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { OrderCreateInput } from '@posshope/shared';
import { prisma } from '../src/prisma.js';
import * as orders from '../src/modules/orders/orders.service.js';

/**
 * Orders a desktop till rang up without a connection and syncs later from its
 * outbox. They must never be lost or doubled, and anything that could not be
 * honoured as captured (price, stock, number, shift) is flagged for review.
 */
describe('offline order sync', () => {
  const tag = randomUUID().slice(0, 8);
  const terminalId = `TST-OFF-${tag}`;
  let branchId: string;
  let menuItemId: string;
  let ingredientId: string;
  let cashier: { id: string; role: 'CASHIER'; branchId: string; terminalId: string };
  let otherCashier: { id: string; role: 'CASHIER'; branchId: string; terminalId: string };
  let shiftId: string;
  const context = () => ({ branchId, terminalId });

  beforeAll(async () => {
    const branch = await prisma.branch.create({
      data: { code: `OFF-${tag}`, name: `Offline ${tag}` },
    });
    branchId = branch.id;
    const category = await prisma.category.create({ data: { name: `Offline ${tag}` } });
    const ingredient = await prisma.ingredient.create({
      data: {
        sku: `OFF-ING-${tag}`,
        name: `Offline Dough ${tag}`,
        unit: 'KG',
        costPerUnit: '2.00',
      },
    });
    ingredientId = ingredient.id;
    await prisma.ingredientStock.create({
      data: { ingredientId, branchId, currentStock: '0.250' },
    });
    const item = await prisma.menuItem.create({
      data: {
        sku: `OFF-${tag}`,
        name: `Offline Pizza ${tag}`,
        categoryId: category.id,
        basePrice: '100.00',
        costPrice: '30.00',
        taxInclusive: true,
      },
    });
    menuItemId = item.id;
    await prisma.recipe.create({
      data: { menuItemId, isActive: true, items: { create: [{ ingredientId, quantity: 0.1 }] } },
    });
    const makeUser = (name: string) =>
      prisma.user.create({
        data: {
          username: `${name}_${tag}`,
          fullName: `${name} ${tag}`,
          passwordHash: 'x',
          role: 'CASHIER',
          branchId,
        },
      });
    const [a, b] = await Promise.all([makeUser('offline_a'), makeUser('offline_b')]);
    cashier = { id: a.id, role: 'CASHIER', branchId, terminalId };
    otherCashier = { id: b.id, role: 'CASHIER', branchId, terminalId };
    const shift = await prisma.shift.create({
      data: {
        shiftNumber: `SH-${tag}`,
        branchId,
        terminalId,
        openedById: a.id,
        openingFloat: '0.00',
        openedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        closedAt: new Date(Date.now() - 60 * 60 * 1000),
        status: 'CLOSED',
      },
    });
    shiftId = shift.id;
  });

  function offlineOrder(
    shortNumber: number,
    overrides: Partial<OrderCreateInput['offline']> = {},
  ): OrderCreateInput {
    return {
      idempotencyKey: `offline-${randomUUID()}`,
      type: 'TAKEAWAY',
      payLater: false,
      isCod: false,
      items: [{ menuItemId, quantity: 1, toppingIds: [] }],
      payments: [{ method: 'CASH', amount: '200.00' }],
      offline: {
        // Rung up two hours ago, inside the (now closed) shift.
        capturedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        shortNumber,
        capturedById: cashier.id,
        subtotal: '100.00',
        discount: '0.00',
        tax: '12.28',
        taxIncluded: '12.28',
        total: '100.00',
        ...overrides,
      },
    };
  }

  it('leases a block of numbers that never overlaps other orders', async () => {
    const lease = await orders.leaseShortNumbers(cashier, context(), 25);
    expect(lease.end - lease.start).toBe(24);
    const online = await orders.createOrder(
      {
        type: 'TAKEAWAY',
        payLater: false,
        isCod: false,
        items: [{ menuItemId, quantity: 1, toppingIds: [] }],
        payments: [{ method: 'CASH', amount: '200.00' }],
      },
      cashier,
      context(),
    );
    expect(online.shortNumber! > lease.end || online.shortNumber! < lease.start).toBe(true);
  });

  it('saves a clean offline order exactly as rung up: number, time, shift, cashier', async () => {
    const lease = await orders.leaseShortNumbers(cashier, context(), 25);
    const input = offlineOrder(lease.start);
    // Synced later by another cashier on the same till.
    const saved = await orders.createOrder(input, otherCashier, context());

    expect(saved.shortNumber).toBe(lease.start);
    expect(saved.total).toBe('100.00');
    expect(saved.offlineCapturedAt).toBe(input.offline!.capturedAt);
    expect(new Date(saved.createdAt).getTime()).toBe(new Date(input.offline!.capturedAt).getTime());
    const row = await prisma.order.findUniqueOrThrow({ where: { id: saved.id } });
    expect(row.cashierId).toBe(cashier.id);
    expect(row.shiftId).toBe(shiftId);
    expect(saved.needsReview).toBe(false);
    expect(saved.syncConflicts.map((conflict) => conflict.type)).toEqual(['CASHIER']);
  });

  it('never doubles an order when the same outbox entry is sent again', async () => {
    const lease = await orders.leaseShortNumbers(cashier, context(), 25);
    const input = offlineOrder(lease.start + 1);
    const [first, second] = await Promise.all([
      orders.createOrder(input, otherCashier, context()),
      orders.createOrder(input, otherCashier, context()),
    ]);
    const third = await orders.createOrder(input, cashier, context());
    expect(second.id).toBe(first.id);
    expect(third.id).toBe(first.id);
    expect(await prisma.order.count({ where: { idempotencyKey: input.idempotencyKey } })).toBe(1);
  });

  it('keeps the amount the customer paid when prices changed, and flags it', async () => {
    const lease = await orders.leaseShortNumbers(cashier, context(), 25);
    await prisma.ingredientStock.update({
      where: { ingredientId_branchId: { ingredientId, branchId } },
      data: { currentStock: '10.000' },
    });
    const saved = await orders.createOrder(
      offlineOrder(lease.start + 2, {
        subtotal: '90.00',
        tax: '11.05',
        taxIncluded: '11.05',
        total: '90.00',
      }),
      cashier,
      context(),
    );
    expect(saved.total).toBe('90.00');
    expect(saved.changeDue).toBe('110.00');
    expect(saved.needsReview).toBe(true);
    expect(saved.syncConflicts).toEqual([
      expect.objectContaining({
        type: 'PRICE',
        review: true,
        details: { charged: '90.00', server: '100.00' },
      }),
    ]);
  });

  it('accepts a sale made with too little stock and records the shortage', async () => {
    const lease = await orders.leaseShortNumbers(cashier, context(), 25);
    await prisma.ingredientStock.update({
      where: { ingredientId_branchId: { ingredientId, branchId } },
      data: { currentStock: '0.050' },
    });
    const saved = await orders.createOrder(offlineOrder(lease.start + 3), cashier, context());
    const stock = await prisma.ingredientStock.findUniqueOrThrow({
      where: { ingredientId_branchId: { ingredientId, branchId } },
    });
    expect(Number(stock.currentStock)).toBeCloseTo(-0.05, 3);
    const stored = await orders.getOrder(saved.id, { id: cashier.id, role: 'ADMIN' } as never);
    expect(stored.needsReview).toBe(true);
    expect(stored.syncConflicts.map((conflict) => conflict.type)).toContain('STOCK');
  });

  it('replaces a printed number this till never leased, and flags it', async () => {
    const saved = await orders.createOrder(offlineOrder(1_999_999_999), cashier, context());
    expect(saved.shortNumber).not.toBe(1_999_999_999);
    expect(saved.needsReview).toBe(true);
    expect(saved.syncConflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'NUMBER',
          details: { printed: 1_999_999_999, saved: saved.shortNumber },
        }),
      ]),
    );
  });

  it('gives a fresh number when a printed number was already used', async () => {
    const lease = await orders.leaseShortNumbers(cashier, context(), 25);
    const first = await orders.createOrder(offlineOrder(lease.start + 4), cashier, context());
    const clash = await orders.createOrder(offlineOrder(lease.start + 4), cashier, context());
    expect(first.shortNumber).toBe(lease.start + 4);
    expect(clash.id).not.toBe(first.id);
    expect(clash.shortNumber).not.toBe(lease.start + 4);
    expect(clash.syncConflicts.map((conflict) => conflict.type)).toContain('NUMBER');
  });

  it('lists only flagged orders under the review filter, and clears the flag when reviewed', async () => {
    const admin = { id: cashier.id, role: 'ADMIN' as const, branchId: null };
    const flagged = await orders.listOrders(
      { needsReview: true, branchId, page: 1, pageSize: 50 } as never,
      admin,
    );
    expect(flagged.items.length).toBeGreaterThan(0);
    expect(flagged.items.every((order) => order.needsReview)).toBe(true);
    const reviewed = await orders.markOrderReviewed(flagged.items[0]!.id, admin);
    expect(reviewed.needsReview).toBe(false);
    expect(reviewed.syncConflicts.length).toBeGreaterThan(0);
  });
});
