import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import type { OrderDto, PrinterDto, SettingsDto, ShiftDto } from '@posshope/shared';
import { toast } from '../components/ui/toast';
import { useI18n } from '../i18n';
import { api } from '../lib/api';
import { hasCapability, useDeviceConfig } from '../lib/device';
import {
  dispatchJobs,
  dispatchPrint,
  jobsForOrder,
  printableFromOrder,
  type DispatchResult,
} from '../lib/print-service';

const PRINTERS_KEY = ['printers'] as const;
/** How old the printer setup may be when a ticket is printed. */
const PRINTERS_FRESH_MS = 15_000;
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
    staleTime: PRINTERS_FRESH_MS,
    // Printers deleted or re-added in the dashboard on another computer show
    // up here without restarting the till.
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
  const printers = useMemo(() => printersQuery.data ?? [], [printersQuery.data]);
  const { settings, categoryOf } = options;

  // Without a device setup (e.g. the browser dashboard) nothing prints automatically.
  const autoReceipts = hasCapability(device, 'AUTO_PRINT_RECEIPTS');
  const autoKitchen = hasCapability(device, 'AUTO_PRINT_KITCHEN');

  /**
   * The saved printer setup as the dashboard has it now. A list older than
   * PRINTERS_FRESH_MS is fetched again before printing (ensureQueryData used
   * to return any cached list, so a till kept printing with printers that had
   * been deleted and re-added). Offline, the last known list is used.
   */
  const loadPrinters = useCallback(async () => {
    try {
      return await queryClient.fetchQuery({
        queryKey: PRINTERS_KEY,
        queryFn: () => api.printers.list(),
        staleTime: PRINTERS_FRESH_MS,
      });
    } catch {
      return queryClient.getQueryData<PrinterDto[]>(PRINTERS_KEY) ?? printersQuery.data ?? [];
    }
  }, [queryClient, printersQuery.data]);

  const report = useCallback(
    (result: DispatchResult): void => {
      for (const failure of result.failed) {
        toast.error(failure.error, t('printing.failedTitle', { printer: failure.printer }));
      }
      const now = Date.now();
      const once = (key: string): boolean => {
        if (now - (skipNotices.get(key) ?? 0) < SKIP_NOTICE_MS) return false;
        skipNotices.set(key, now);
        return true;
      };
      for (const skip of result.skipped) {
        if (!once(`skip|${skip.printer}|${skip.reason}`)) continue;
        toast.error(skip.reason, t('printing.failedTitle', { printer: skip.printer }));
      }
      // Offline, paused or out of paper: Windows holds the ticket until it is fixed.
      for (const warning of result.warnings) {
        if (!once(`warn|${warning.printer}|${warning.warning}`)) continue;
        toast.error(warning.warning, t('printing.warningTitle', { printer: warning.printer }));
      }
      if (result.unrouted.length > 0) {
        const items = [...new Set(result.unrouted)].sort();
        if (once(`unrouted|${items.join('|')}`)) {
          toast.error(
            t('printing.unrouted', { items: items.join(', ') }),
            t('printing.unroutedTitle'),
          );
        }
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
      const full = printableFromOrder(order, categoryOf, taxRate);
      // Items added to an open tab print in the kitchen only.
      const jobs = jobsForOrder(full, {
        kitchen: autoKitchen,
        receipts: !addedItems && autoReceipts,
        kitchenOrder: addedItems
          ? printableFromOrder({ ...order, items: addedItems }, categoryOf, taxRate)
          : full,
      });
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

  /**
   * The till prints website orders (see website-orders.ts): the customer
   * receipt and a ticket at each station whose categories the order contains.
   * Only a terminal set up to print both receipts and kitchen tickets does.
   */
  const printsWebsiteOrders = autoReceipts && autoKitchen;
  const printWebsiteOrder = useCallback(
    async (order: OrderDto): Promise<void> => {
      if (!printsWebsiteOrders) return;
      const configured = await loadPrinters();
      if (configured.length === 0) return;
      const full = printableFromOrder(order, categoryOf, settings?.taxRate ?? null);
      const results = await dispatchJobs({
        jobs: jobsForOrder(full, { kitchen: true, receipts: true }),
        printers: configured,
        settings,
        dedupeKey: order.id,
      });
      for (const result of results.values()) report(result);
    },
    [printsWebsiteOrders, loadPrinters, categoryOf, settings, report],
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

  return { printers, device, printNewOrder, printsWebsiteOrders, printWebsiteOrder, reprint, printZReport };
}
