import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useStationPrinting } from '../../hooks/useStationPrinting';
import { api } from '../../lib/api';
import { canPrintSilently } from '../../lib/print-service';
import {
  readWebsiteOrderState,
  saveWebsiteOrderState,
  selectWebsiteOrders,
  type WebsiteOrderState,
} from '../../lib/website-orders';
import { useAuthStore } from '../../store/auth';

const POLL_INTERVAL_MS = 5_000;

/** Local calendar day (YYYY-MM-DD) on this terminal. */
function today(): string {
  return new Date().toLocaleDateString('en-CA');
}

/**
 * Prints website orders on the till, whatever screen it shows: the customer
 * receipt plus a ticket at each station whose categories the order contains.
 * Renders nothing. Only a desktop terminal set up to print receipts and
 * kitchen tickets (the POS till) does this; see website-orders.ts.
 */
export function WebsiteOrderPrinter(): null {
  const can = useAuthStore((state) => state.can);
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.settings.get(),
    staleTime: 60_000,
  });
  const station = useStationPrinting({ settings: settings.data });
  const active = station.printsWebsiteOrders && canPrintSilently() && can('orders:read:own');

  const orders = useQuery({
    queryKey: ['orders', 'website-to-print'],
    queryFn: () => api.orders.list({ channel: 'ONLINE', today: true, page: 1, pageSize: 50 }),
    enabled: active && settings.isSuccess,
    staleTime: 0,
    refetchInterval: POLL_INTERVAL_MS,
    refetchIntervalInBackground: true,
  });

  const state = useRef<WebsiteOrderState | null>(null);
  const printWebsiteOrder = station.printWebsiteOrder;

  useEffect(() => {
    const list = orders.data?.items;
    if (!active || !list) return;
    state.current ??= readWebsiteOrderState();
    const { toPrint, next } = selectWebsiteOrders(list, state.current, today());
    // Remembered before printing, so the next poll never starts a second copy.
    state.current = next;
    saveWebsiteOrderState(next);
    for (const order of toPrint) void printWebsiteOrder(order);
  }, [active, orders.data, printWebsiteOrder]);

  return null;
}
