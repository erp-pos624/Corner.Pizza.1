import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import type { KitchenOrderDto, OrderDto, SettingsDto, ShiftDto } from '@posshope/shared';
import { toast } from '../components/ui/toast';
import { useI18n } from '../i18n';
import { api } from '../lib/api';
import { hasCapability, useDeviceConfig } from '../lib/device';
import {
  dispatchJobs,
  dispatchPrint,
  printableFromKitchen,
  printableFromOrder,
  type DispatchResult,
  type PrintJob,
} from '../lib/print-service';

const PRINTERS_KEY = ['printers'] as const;
/** A missing printer is reported once per this window, not on every order. */
const SKIP_NOTICE_MS = 10 * 60_000;
const skipNotices = new Map<string, number>();

/**
 * Automatic printing for this terminal, driven by its device setup and the
 * printers configured in the dashboard. Every function reports whether any
 * configured printer took the job, so callers can fall back to the dialog.
 */
export function useStationPrinting(options: {
  settings: SettingsDto | null | undefined;
  categoryOf?: (menuItemId: string) => string | null;
}) {
  const { t } = useI18n();
  const device = useDeviceConfig();
  const queryClient = useQueryClient();
  const printersQuery = useQuery({
    queryKey: PRINTERS_KEY,
    queryFn: () => api.printers.list(),
    staleTime: 60_000,
  });
  const printers = useMemo(() => printersQuery.data ?? [], [printersQuery.data]);
  const { settings, categoryOf } = options;

  // Without a device setup (e.g. the browser dashboard) nothing prints automatically.
  const autoReceipts = hasCapability(device, 'AUTO_PRINT_RECEIPTS');
  const autoKitchen = hasCapability(device, 'AUTO_PRINT_KITCHEN');

  /**
   * The saved printer setup, waiting for it if the first order is placed
   * before the background load finished (that race used to drop prints).
   */
  const loadPrinters = useCallback(async () => {
    try {
      return await queryClient.ensureQueryData({
        queryKey: PRINTERS_KEY,
        queryFn: () => api.printers.list(),
      });
    } catch {
      return printersQuery.data ?? [];
    }
  }, [queryClient, printersQuery.data]);

  const report = useCallback(
    (result: DispatchResult): void => {
      for (const failure of result.failed) {
        toast.error(failure.error, t('printing.failedTitle', { printer: failure.printer }));
      }
      const now = Date.now();
      for (const skip of result.skipped) {
        const key = `${skip.printer}|${skip.reason}`;
        if (now - (skipNotices.get(key) ?? 0) < SKIP_NOTICE_MS) continue;
        skipNotices.set(key, now);
        toast.error(skip.reason, t('printing.failedTitle', { printer: skip.printer }));
      }
    },
    [t],
  );

  /**
   * After checkout: kitchen ticket, customer receipt and (for delivery) the
   * dispatch slip. `addedItems` is set when items were added to an open tab;
   * then only the kitchen gets the new lines.
   */
  const printNewOrder = useCallback(
    async (
      order: OrderDto,
      addedItems: OrderDto['items'] | null,
    ): Promise<{ kitchenRouted: boolean; kitchenWanted: boolean }> => {
      const configured = await loadPrinters();
      if (configured.length === 0) return { kitchenRouted: false, kitchenWanted: autoKitchen };
      const taxRate = settings?.taxRate ?? null;
      const jobs: PrintJob[] = [];
      if (autoKitchen) {
        jobs.push({
          job: 'KITCHEN',
          order: printableFromOrder(addedItems ? { ...order, items: addedItems } : order, categoryOf, taxRate),
        });
      }
      if (!addedItems && autoReceipts) {
        const full = printableFromOrder(order, categoryOf, taxRate);
        jobs.push({ job: 'CUSTOMER_RECEIPT', order: full });
        if (order.type === 'DELIVERY') jobs.push({ job: 'DELIVERY_DISPATCH', order: full });
      }
      if (jobs.length === 0) return { kitchenRouted: false, kitchenWanted: false };

      // Items added to an open tab are a new print run for the same order.
      const dedupeKey = addedItems ? `${order.id}:${addedItems.map((item) => item.id).join(',')}` : order.id;
      const results = await dispatchJobs({ jobs, printers: configured, settings, dedupeKey });
      for (const result of results.values()) report(result);
      const kitchen = results.get('KITCHEN');
      return { kitchenRouted: Boolean(kitchen && !kitchen.noRoute), kitchenWanted: autoKitchen };
    },
    [loadPrinters, settings, categoryOf, autoKitchen, autoReceipts, report],
  );

  /** KDS: a ticket that just arrived (online, Talabat or another till). */
  const printKitchenTicket = useCallback(
    async (order: KitchenOrderDto): Promise<boolean> => {
      if (!autoKitchen) return false;
      const configured = await loadPrinters();
      if (configured.length === 0) return false;
      const result = await dispatchPrint({
        job: 'KITCHEN',
        printers: configured,
        settings,
        order: printableFromKitchen(order),
        dedupeKey: order.id,
      });
      report(result);
      return !result.noRoute;
    },
    [autoKitchen, loadPrinters, settings, report],
  );

  /** Manual reprint of one job for an existing order. */
  const reprint = useCallback(
    async (job: 'CUSTOMER_RECEIPT' | 'KITCHEN' | 'DELIVERY_DISPATCH', order: OrderDto) => {
      const result = await dispatchPrint({
        job,
        printers: await loadPrinters(),
        settings,
        order: printableFromOrder(order, categoryOf, settings?.taxRate ?? null),
      });
      report(result);
      return result;
    },
    [loadPrinters, settings, categoryOf, report],
  );

  const printZReport = useCallback(
    async (shift: ShiftDto) => {
      const result = await dispatchPrint({
        job: 'SHIFT_Z_REPORT',
        printers: await loadPrinters(),
        settings,
        shift,
      });
      report(result);
      return result;
    },
    [loadPrinters, settings, report],
  );

  return { printers, device, printNewOrder, printKitchenTicket, reprint, printZReport };
}
