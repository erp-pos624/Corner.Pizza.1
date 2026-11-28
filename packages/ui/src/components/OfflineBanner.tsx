import { AlertTriangle, CloudOff, Loader2, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { OutboxBridge, OutboxEntrySummary, OutboxStatus } from '@posshope/shared';
import { useI18n } from '../i18n';
import { formatDateTime, formatMoney } from '../lib/format';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import { Dialog, DialogContent } from './ui/dialog';

const LOW_NUMBERS = 5;

function useOutboxStatus(outbox: OutboxBridge): OutboxStatus | null {
  const [status, setStatus] = useState<OutboxStatus | null>(null);
  useEffect(() => {
    let active = true;
    void outbox.status().then((value) => active && setStatus(value));
    const unsubscribe = outbox.onStatus((value) => setStatus(value));
    return () => {
      active = false;
      unsubscribe();
    };
  }, [outbox]);
  return status;
}

/**
 * Desktop till: a slim, non-blocking strip instead of the full-screen offline
 * notice. Cash orders keep working (they wait in the till's outbox) and the
 * strip says how many are waiting, syncing or need attention.
 */
export function OfflineBanner({
  outbox,
  offline,
  checking,
  recheck,
}: {
  outbox: OutboxBridge;
  offline: boolean;
  checking: boolean;
  recheck: () => void;
}): ReactElement | null {
  const { t } = useI18n();
  const status = useOutboxStatus(outbox);
  const [open, setOpen] = useState(false);
  const wasOffline = useRef(offline);

  // The connection just came back: send whatever is waiting straight away.
  useEffect(() => {
    if (wasOffline.current && !offline) void outbox.syncNow();
    wasOffline.current = offline;
  }, [offline, outbox]);

  const pending = status?.pending ?? 0;
  const attention = status?.needsReview ?? 0;
  const flagged = status?.flagged ?? 0;
  const numbersLow = offline && status !== null && status.numbersLeft < LOW_NUMBERS;
  if (!offline && pending === 0 && attention === 0 && flagged === 0) {
    return open ? (
      <OutboxDialog outbox={outbox} status={status} onClose={() => setOpen(false)} />
    ) : null;
  }

  const tone = offline || attention > 0 ? 'warn' : 'info';
  return (
    <>
      <div
        role="status"
        aria-live="polite"
        className={cn(
          'no-print fixed inset-x-0 top-0 z-[90] flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 py-1.5 text-sm shadow-sm',
          tone === 'warn'
            ? 'bg-amber-500 text-amber-950'
            : 'bg-secondary text-secondary-foreground',
        )}
      >
        {offline ? <CloudOff className="h-4 w-4 shrink-0" aria-hidden="true" /> : null}
        {!offline && status?.syncing ? (
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        ) : null}
        {!offline && attention > 0 ? (
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
        ) : null}
        <span className="font-semibold">
          {offline
            ? t('offline.banner.offlineTitle')
            : pending > 0
              ? t('offline.banner.syncing', { count: pending })
              : attention > 0
                ? t('offline.banner.attention', { count: attention })
                : t('offline.banner.flagged', { count: flagged })}
        </span>
        {offline ? <span>{t('offline.banner.offline')}</span> : null}
        {offline && pending > 0 ? (
          <span className="rounded-full bg-amber-950/15 px-2 py-0.5 text-xs font-semibold">
            {t('offline.banner.waiting', { count: pending })}
          </span>
        ) : null}
        {numbersLow ? (
          <span className="font-semibold">
            {t('offline.banner.numbersLow', { count: status.numbersLeft })}
          </span>
        ) : null}
        <span className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="rounded-md px-2 py-0.5 text-xs font-semibold underline-offset-2 hover:underline"
          >
            {t('offline.banner.view')}
          </button>
          {offline ? (
            <button
              type="button"
              onClick={recheck}
              disabled={checking}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-semibold hover:underline disabled:opacity-60"
            >
              {checking ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              {t('offline.banner.retry')}
            </button>
          ) : null}
        </span>
      </div>
      {open ? (
        <OutboxDialog outbox={outbox} status={status} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function OutboxDialog({
  outbox,
  status,
  onClose,
}: {
  outbox: OutboxBridge;
  status: OutboxStatus | null;
  onClose: () => void;
}): ReactElement {
  const { t } = useI18n();
  const [entries, setEntries] = useState<OutboxEntrySummary[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void outbox.list().then(setEntries);
  }, [outbox, status]);

  const run = async (action: () => Promise<OutboxStatus>): Promise<void> => {
    setBusy(true);
    try {
      await action();
      setEntries(await outbox.list());
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent
        title={t('offline.banner.dialogTitle')}
        description={t('offline.banner.dialogDescription')}
        className="max-w-2xl"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {status?.lastSyncAt
              ? t('offline.banner.lastSync', { date: formatDateTime(status.lastSyncAt) })
              : null}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => outbox.syncNow())}
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {t('offline.banner.syncNow')}
          </Button>
        </div>
        {entries.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {t('offline.banner.empty')}
          </p>
        ) : (
          <ul className="max-h-[50vh] divide-y divide-border overflow-auto rounded-md border border-border">
            {entries.map((entry) => (
              <li
                key={entry.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-sm"
              >
                <span className="numeric w-16 font-bold">#{entry.shortNumber}</span>
                <span className="text-muted-foreground">{formatDateTime(entry.createdAt)}</span>
                <span className="numeric font-semibold">{formatMoney(entry.total)}</span>
                {entry.cashierName ? (
                  <span className="text-muted-foreground">{entry.cashierName}</span>
                ) : null}
                <span
                  className={cn(
                    'ms-auto rounded-full px-2 py-0.5 text-xs font-semibold',
                    entry.state === 'SYNCED'
                      ? entry.conflicts
                        ? 'bg-amber-100 text-amber-900'
                        : 'bg-emerald-100 text-emerald-900'
                      : entry.state === 'NEEDS_REVIEW'
                        ? 'bg-destructive/10 text-destructive'
                        : 'bg-muted text-foreground',
                  )}
                >
                  {t(`offline.banner.state.${entry.state}` as never)}
                </span>
                {entry.state === 'NEEDS_REVIEW' ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void run(() => outbox.retry(entry.id))}
                  >
                    {t('offline.banner.retry')}
                  </Button>
                ) : null}
                {entry.state === 'SYNCED' && entry.serverOrderNumber ? (
                  <span className="basis-full text-xs text-muted-foreground">
                    {entry.conflicts
                      ? t('offline.banner.differences')
                      : t('offline.banner.synced', { number: entry.serverOrderNumber })}
                  </span>
                ) : null}
                {entry.lastError && entry.state !== 'SYNCED' ? (
                  <span className="basis-full text-xs text-destructive">{entry.lastError}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
