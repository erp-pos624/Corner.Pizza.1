import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OutboxBridge, OutboxStatus } from '@posshope/shared';
import { OfflineBanner } from './OfflineBanner';

function fakeOutbox(initial: Partial<OutboxStatus>) {
  let listener: ((status: OutboxStatus) => void) | null = null;
  const base: OutboxStatus = {
    pending: 0,
    needsReview: 0,
    flagged: 0,
    numbersLeft: 30,
    syncing: false,
    lastSyncAt: null,
    offline: false,
    ...initial,
  };
  const outbox: OutboxBridge = {
    takeNumber: vi.fn(),
    enqueue: vi.fn(),
    list: vi.fn(async () => []),
    status: vi.fn(async () => base),
    syncNow: vi.fn(async () => base),
    retry: vi.fn(),
    onStatus: (next) => {
      listener = next;
      return () => (listener = null);
    },
  };
  return { outbox, push: (status: Partial<OutboxStatus>) => listener?.({ ...base, ...status }) };
}

describe('OfflineBanner', () => {
  it('says the till is offline and how many orders are waiting, without blocking the screen', async () => {
    const { outbox } = fakeOutbox({ pending: 2 });
    render(<OfflineBanner outbox={outbox} offline checking={false} recheck={() => {}} />);
    const strip = await screen.findByRole('status');
    expect(strip).toHaveTextContent('Offline');
    expect(strip).toHaveTextContent('2 waiting');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('shows syncing progress once back online, then disappears when everything is sent', async () => {
    const { outbox, push } = fakeOutbox({ pending: 3, syncing: true });
    render(<OfflineBanner outbox={outbox} offline={false} checking={false} recheck={() => {}} />);
    expect(await screen.findByRole('status')).toHaveTextContent('Syncing 3 offline orders');
    act(() => push({ pending: 0, syncing: false }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('sends waiting orders as soon as the connection comes back', async () => {
    const { outbox } = fakeOutbox({ pending: 1 });
    const { rerender } = render(
      <OfflineBanner outbox={outbox} offline checking={false} recheck={() => {}} />,
    );
    await screen.findByRole('status');
    rerender(<OfflineBanner outbox={outbox} offline={false} checking={false} recheck={() => {}} />);
    expect(outbox.syncNow).toHaveBeenCalledTimes(1);
  });

  it('warns when the till is running out of offline numbers', async () => {
    const { outbox } = fakeOutbox({ numbersLeft: 3 });
    render(<OfflineBanner outbox={outbox} offline checking={false} recheck={() => {}} />);
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Only 3 offline order numbers left',
    );
  });
});
