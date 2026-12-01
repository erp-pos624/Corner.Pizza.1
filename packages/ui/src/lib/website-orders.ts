/**
 * Which website orders the till prints, and when.
 *
 * The till (a terminal set up to print receipts and kitchen tickets) prints
 * every website order once: the customer receipt at the receipt printer and a
 * ticket at each station whose categories the order contains. The kitchen
 * screen no longer prints them, so nothing is printed twice.
 *
 * An order is printed once it is active for the kitchen: pending, confirmed
 * or preparing, and not a card order still waiting for (or having failed)
 * payment, the same rule as the kitchen board. What was printed is
 * remembered on this computer, so after a restart (the same day or the next
 * morning) the till prints the orders that arrived while it was closed,
 * without printing any order twice. On the very first start it only
 * remembers the orders already there.
 */
import type { OrderDto } from '@posshope/shared';

const ACTIVE = new Set<OrderDto['status']>(['pending', 'confirmed', 'preparing']);
const AWAITING_PAYMENT = new Set<OrderDto['paymentStatus']>(['PENDING_PAYMENT', 'PAYMENT_FAILED']);

export function isPrintableWebsiteOrder(order: OrderDto): boolean {
  return (
    order.channel === 'ONLINE' &&
    ACTIVE.has(order.status) &&
    !AWAITING_PAYMENT.has(order.paymentStatus)
  );
}

export interface WebsiteOrderState {
  /** Business day (YYYY-MM-DD) the state belongs to. */
  day: string;
  /** Orders printed (or already there at the first start) today. */
  handled: string[];
}

/**
 * The orders to print now, oldest first, and the state to keep. Without any
 * state (the very first start) the orders already there are only remembered.
 * The server lists today's orders only (since midnight, Cairo time), so on a
 * new day every unprinted active order is today's and prints, including one
 * that came in just after midnight or before the till was opened. The ids
 * printed recently are kept across the day change, so nothing prints twice.
 */
export function selectWebsiteOrders(
  orders: readonly OrderDto[],
  state: WebsiteOrderState | null,
  today: string,
): { toPrint: OrderDto[]; next: WebsiteOrderState } {
  const printable = orders.filter(isPrintableWebsiteOrder);
  if (!state) {
    return { toPrint: [], next: { day: today, handled: printable.map((order) => order.id) } };
  }
  const handled = new Set(state.handled);
  const toPrint = printable
    .filter((order) => !handled.has(order.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  // A new day keeps only the last ids of the previous one, for the orders
  // around midnight; today's list keeps growing until tomorrow.
  const kept = state.day === today ? state.handled : state.handled.slice(-100);
  return {
    toPrint,
    next: { day: today, handled: [...kept, ...toPrint.map((order) => order.id)] },
  };
}

const STORAGE_KEY = 'corner-website-orders-printed';

export function readWebsiteOrderState(): WebsiteOrderState | null {
  try {
    const value = JSON.parse(
      window.localStorage.getItem(STORAGE_KEY) ?? 'null',
    ) as WebsiteOrderState | null;
    return value && typeof value.day === 'string' && Array.isArray(value.handled) ? value : null;
  } catch {
    return null;
  }
}

export function saveWebsiteOrderState(state: WebsiteOrderState): void {
  try {
    // Keep the list short: today's orders only, newest 500.
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...state, handled: state.handled.slice(-500) }),
    );
  } catch {
    // Storage full or unavailable: the till still prints, it just may not
    // catch up after a restart.
  }
}
