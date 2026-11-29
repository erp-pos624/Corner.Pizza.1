import type { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

const qty = (value: number | Prisma.Decimal | string): string => Number(value).toFixed(3);

/**
 * Reconciles the persisted alert state for one ingredient at one store after a
 * stock mutation. A condition produces at most one OPEN alert; repeat sales
 * only refresh its figures, and resolving/restocking closes it.
 */
export async function syncStockAlerts(
  tx: Tx,
  ingredientId: string,
  branchId: string,
): Promise<void> {
  const stock = await tx.ingredientStock.findUnique({
    where: { ingredientId_branchId: { ingredientId, branchId } },
    select: { currentStock: true, minStock: true },
  });
  const current = Number(stock?.currentStock ?? 0);
  const min = Number(stock?.minStock ?? 0);
  const type = current <= 0 ? ('OUT' as const) : current <= min ? ('LOW' as const) : null;
  const threshold = type === 'OUT' ? 0 : min;

  await tx.stockAlert.updateMany({
    where: {
      ingredientId,
      branchId,
      status: 'OPEN',
      ...(type ? { type: { not: type } } : {}),
    },
    data: { status: 'RESOLVED', resolvedAt: new Date() },
  });

  if (!type) return;

  const existing = await tx.stockAlert.findFirst({
    where: { ingredientId, branchId, type, status: 'OPEN' },
    select: { id: true },
  });
  if (existing) {
    await tx.stockAlert.update({
      where: { id: existing.id },
      data: { currentStock: qty(current), threshold: qty(threshold) },
    });
    return;
  }
  await tx.stockAlert.create({
    data: {
      ingredientId,
      branchId,
      type,
      currentStock: qty(current),
      threshold: qty(threshold),
    },
  });
}

/**
 * Batched form of `syncStockAlerts` for many ingredients at once (checkout,
 * cancellations): the same rules, in 2–4 queries instead of 2–4 per
 * ingredient. Stock-alert rows are touched in sorted order, matching the
 * stock-row lock order used by the order flow.
 */
export async function syncStockAlertsMany(
  tx: Tx,
  pairs: ReadonlyArray<{ ingredientId: string; branchId: string }>,
): Promise<void> {
  const unique = new Map<string, { ingredientId: string; branchId: string }>();
  for (const pair of pairs) {
    const key = `${pair.branchId}:${pair.ingredientId}`;
    if (!unique.has(key)) unique.set(key, pair);
  }
  const ordered = [...unique.values()].sort(
    (a, b) =>
      a.branchId.localeCompare(b.branchId) || a.ingredientId.localeCompare(b.ingredientId),
  );
  if (ordered.length === 0) return;

  const stocks = await tx.ingredientStock.findMany({
    where: { OR: ordered.map(({ ingredientId, branchId }) => ({ ingredientId, branchId })) },
    select: { ingredientId: true, branchId: true, currentStock: true, minStock: true },
  });
  const stockByKey = new Map(stocks.map((row) => [`${row.branchId}:${row.ingredientId}`, row]));
  const wanted = ordered.map((pair) => {
    const stock = stockByKey.get(`${pair.branchId}:${pair.ingredientId}`);
    const current = Number(stock?.currentStock ?? 0);
    const min = Number(stock?.minStock ?? 0);
    const type = current <= 0 ? ('OUT' as const) : current <= min ? ('LOW' as const) : null;
    return { ...pair, type, current, threshold: type === 'OUT' ? 0 : min };
  });

  // Close every open alert that no longer matches the stock level.
  await tx.stockAlert.updateMany({
    where: {
      status: 'OPEN',
      OR: wanted.map(({ ingredientId, branchId, type }) => ({
        ingredientId,
        branchId,
        ...(type ? { type: { not: type } } : {}),
      })),
    },
    data: { status: 'RESOLVED', resolvedAt: new Date() },
  });

  const alerting = wanted.filter((entry) => entry.type !== null);
  if (alerting.length === 0) return;

  const open = await tx.stockAlert.findMany({
    where: {
      status: 'OPEN',
      OR: alerting.map(({ ingredientId, branchId, type }) => ({ ingredientId, branchId, type: type! })),
    },
    select: { id: true, ingredientId: true, branchId: true, type: true },
    orderBy: [{ branchId: 'asc' }, { ingredientId: 'asc' }],
  });
  const openByKey = new Map(open.map((row) => [`${row.branchId}:${row.ingredientId}:${row.type}`, row]));

  const toCreate: Prisma.StockAlertCreateManyInput[] = [];
  for (const entry of alerting) {
    const existing = openByKey.get(`${entry.branchId}:${entry.ingredientId}:${entry.type}`);
    if (existing) {
      // Refresh the figures on the alert already open for this condition.
      await tx.stockAlert.update({
        where: { id: existing.id },
        data: { currentStock: qty(entry.current), threshold: qty(entry.threshold) },
      });
    } else {
      toCreate.push({
        ingredientId: entry.ingredientId,
        branchId: entry.branchId,
        type: entry.type!,
        currentStock: qty(entry.current),
        threshold: qty(entry.threshold),
      });
    }
  }
  if (toCreate.length > 0) await tx.stockAlert.createMany({ data: toCreate });
}
