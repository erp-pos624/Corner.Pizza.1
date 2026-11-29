import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrderCreateInput } from '@posshope/shared';

const mocks = vi.hoisted(() => ({
  menuItemFindMany: vi.fn(),
  toppingFindMany: vi.fn(),
  orderFindUnique: vi.fn(),
  invoiceFindUnique: vi.fn(),
  branchFindUnique: vi.fn(),
  transaction: vi.fn(),
  getSettings: vi.fn(),
  recordAudit: vi.fn(),
  findOpenShift: vi.fn(),
  queryRaw: vi.fn(async () => [{ value: 10001 }]),
  orderFindUniqueOrThrow: vi.fn(),
}));

vi.mock('../../prisma.js', () => ({
  prisma: {
    menuItem: { findMany: mocks.menuItemFindMany },
    topping: { findMany: mocks.toppingFindMany },
    branch: { findUnique: mocks.branchFindUnique },
    customer: { findUnique: vi.fn() },
    discount: { findUnique: vi.fn() },
    diningTable: { findUnique: vi.fn() },
    order: { findUnique: mocks.orderFindUnique, findUniqueOrThrow: mocks.orderFindUniqueOrThrow },
    invoice: { findUnique: mocks.invoiceFindUnique },
    $transaction: mocks.transaction,
    $queryRaw: mocks.queryRaw,
  },
}));

vi.mock('../../lib/branches.js', () => ({ findOpenShift: mocks.findOpenShift }));
vi.mock('../../lib/settings.js', () => ({ getSettings: mocks.getSettings }));
vi.mock('../../lib/audit.js', () => ({ recordAudit: mocks.recordAudit }));
vi.mock('../../lib/mappers.js', () => ({
  toOrderDto: (order: { id: string }) => ({ id: order.id }),
  orderInclude: {},
  toDbStatus: (status: string) => status,
  toApiStatus: (status: string) => status,
}));

import { createOrder } from './orders.service.js';

const input: OrderCreateInput = {
  type: 'TAKEAWAY',
  payLater: false,
  isCod: false,
  items: [{ menuItemId: 'menu-1', quantity: 2, toppingIds: [] }],
  payments: [{ method: 'CASH', amount: '100.00' }],
};

const actor = { id: 'cashier-1', role: 'CASHIER' as const };

function menuItem() {
  return {
    id: 'menu-1',
    name: 'Margherita',
    nameAr: null,
    kind: 'PIZZA',
    imageUrl: null,
    isAvailable: true,
    hasSizes: false,
    basePrice: '50.00',
    sizes: [],
    recipes: [
      {
        id: 'recipe-1',
        menuItemId: 'menu-1',
        sizeId: null,
        isActive: true,
        items: [
          {
            ingredientId: 'ing-1',
            quantity: 0.5,
            ingredient: { averageCost: '2.00', costPerUnit: '2.00' },
          },
        ],
      },
    ],
  };
}

function successfulTx() {
  const created = {
    id: 'order-1',
    orderNumber: 'ORD-1',
    createdAt: new Date('2026-11-12T12:00:00Z'),
    total: { toString: () => '100.00' },
    type: 'TAKEAWAY',
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
  };
  return {
    $queryRaw: vi.fn().mockResolvedValue([{ ingredientId: 'ing-1' }]),
    ingredientStock: {
      findMany: vi.fn().mockResolvedValue([
        { ingredientId: 'ing-1', branchId: 'branch-main', currentStock: '5.000', minStock: '1.000' },
      ]),
      findUnique: vi.fn().mockResolvedValue({ currentStock: '4.000', minStock: '1.000' }),
    },
    ingredient: {
      findMany: vi.fn().mockResolvedValue([{ id: 'ing-1', name: 'Flour', unit: 'KG' }]),
    },
    stockAlert: {
      updateMany: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      createMany: vi.fn(),
      update: vi.fn(),
    },
    order: { create: vi.fn().mockResolvedValue(created) },
    orderItem: { createMany: vi.fn() },
    orderItemTopping: { createMany: vi.fn() },
    payment: { createMany: vi.fn() },
    invoice: { create: vi.fn() },
    inventoryMovement: { createMany: vi.fn() },
  };
}

describe('createOrder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.branchFindUnique.mockResolvedValue({ id: 'branch-main', isActive: true });
    mocks.findOpenShift.mockResolvedValue(null);
    mocks.getSettings.mockResolvedValue({
      taxRate: '0.00',
      deliveryFee: '25.00',
      maxCashierDiscountPct: '20.00',
      stockPolicy: 'BLOCK',
    } as never);
    mocks.toppingFindMany.mockResolvedValue([]);
    mocks.orderFindUnique.mockResolvedValue(null);
    mocks.invoiceFindUnique.mockResolvedValue(null);
    mocks.menuItemFindMany.mockResolvedValue([]);
    mocks.orderFindUniqueOrThrow.mockResolvedValue({ id: 'order-1' });
  });

  it('refuses toppings on an item that is not a pizza', async () => {
    mocks.menuItemFindMany.mockResolvedValue([{ ...menuItem(), name: 'Cola', kind: 'DRINK' }]);
    mocks.toppingFindMany.mockResolvedValue([
      { id: 'top-1', name: 'Extra Mozzarella', nameAr: null, price: '60.00', isAvailable: true, ingredientId: null, ingredientQuantity: 0, ingredient: null },
    ]);
    await expect(
      createOrder({ ...input, items: [{ menuItemId: 'menu-1', quantity: 1, toppingIds: ['top-1'] }] }, actor),
    ).rejects.toThrow('Toppings can only be added to pizzas, not Cola');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('accepts toppings on a pizza', async () => {
    mocks.menuItemFindMany.mockResolvedValue([menuItem()]);
    mocks.toppingFindMany.mockResolvedValue([
      { id: 'top-1', name: 'Extra Mozzarella', nameAr: null, price: '60.00', isAvailable: true, ingredientId: null, ingredientQuantity: 0, ingredient: null },
    ]);
    const reachedWrite = new Error('reached the database write');
    mocks.transaction.mockRejectedValue(reachedWrite);
    await expect(
      createOrder(
        {
          ...input,
          items: [{ menuItemId: 'menu-1', quantity: 1, toppingIds: ['top-1'] }],
          payments: [{ method: 'CASH', amount: '110.00' }],
        },
        actor,
      ),
    ).rejects.toBe(reachedWrite);
  });

  it('rejects the sale without touching stock when an ingredient is short', async () => {
    mocks.menuItemFindMany.mockResolvedValue([menuItem()] as never);

    const tx = {
      $queryRaw: vi.fn(),
      ingredientStock: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ ingredientId: 'ing-1', currentStock: '0.500' }]),
      },
      ingredient: {
        findMany: vi.fn().mockResolvedValue([{ id: 'ing-1', name: 'Flour', unit: 'KG' }]),
      },
      order: { create: vi.fn().mockResolvedValue({ id: 'order-1', orderNumber: 'ORD-1' }) },
      orderItem: { createMany: vi.fn() },
      orderItemTopping: { createMany: vi.fn() },
      payment: { createMany: vi.fn() },
      invoice: { create: vi.fn() },
      inventoryMovement: { createMany: vi.fn() },
    };
    mocks.transaction.mockImplementation((callback: (client: typeof tx) => Promise<unknown>) =>
      callback(tx),
    );

    await expect(createOrder(input, actor)).rejects.toMatchObject({
      code: 'INSUFFICIENT_STOCK',
      statusCode: 409,
      details: {
        shortages: [
          {
            ingredientId: 'ing-1',
            ingredientName: 'Flour',
            unit: 'KG',
            required: '1.000',
            available: '0.500',
          },
        ],
      },
    });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.inventoryMovement.createMany).not.toHaveBeenCalled();
  });

  it('returns the original order when the same key is replayed by the same cashier', async () => {
    mocks.orderFindUnique.mockResolvedValue({ id: 'order-existing', cashierId: actor.id });

    const result = await createOrder({ ...input, idempotencyKey: 'checkout-key-0001' }, actor);

    expect(result).toEqual({ id: 'order-existing' });
    expect(mocks.transaction).not.toHaveBeenCalled();
    // A replay never consumes a short order number.
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it('rejects a key already used by a different cashier', async () => {
    mocks.orderFindUnique.mockResolvedValue({ id: 'order-existing', cashierId: 'cashier-2' });

    await expect(
      createOrder({ ...input, idempotencyKey: 'checkout-key-0001' }, actor),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('rejects a deactivated branch before writing anything', async () => {
    mocks.branchFindUnique.mockResolvedValue({ id: 'branch-main', isActive: false });

    await expect(createOrder(input, actor)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
    });
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('returns the winner when a concurrent retry loses the unique race', async () => {
    mocks.menuItemFindMany.mockResolvedValue([menuItem()] as never);
    mocks.orderFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'order-raced', cashierId: actor.id });
    mocks.transaction.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['idempotencyKey'] },
      }),
    );

    const result = await createOrder({ ...input, idempotencyKey: 'checkout-key-0002' }, actor);

    expect(result).toEqual({ id: 'order-raced' });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it('persists the idempotency key and decrements branch stock on the new order', async () => {
    mocks.menuItemFindMany.mockResolvedValue([menuItem()] as never);
    const tx = successfulTx();
    mocks.transaction.mockImplementation((callback: (client: typeof tx) => Promise<unknown>) =>
      callback(tx),
    );

    const result = await createOrder({ ...input, idempotencyKey: 'checkout-key-0003' }, actor);

    expect(result).toEqual({ id: 'order-1' });
    expect(tx.order.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          idempotencyKey: 'checkout-key-0003',
          shortNumber: 10001,
          branchId: 'branch-main',
          cashierId: 'cashier-1',
        }),
      }),
    );
    // Lines go in as one bulk insert; stock is decremented in one statement.
    expect(tx.orderItem.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ menuItemId: 'menu-1', quantity: 2 })],
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.inventoryMovement.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            ingredientId: 'ing-1',
            branchId: 'branch-main',
            type: 'SALE_DEDUCTION',
            quantity: '-1.000',
          }),
        ]),
      }),
    );
  });
});
