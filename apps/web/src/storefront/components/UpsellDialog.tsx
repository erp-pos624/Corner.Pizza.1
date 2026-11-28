import { Check, Plus, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useI18n, type MessageKey } from '../i18n';
import { formatMoney } from '../lib/format';
import type { UpsellGroup, UpsellKind, UpsellPick } from '../lib/upsell';
import { MealImage, cx } from './ui';

const GROUP_TITLE: Record<UpsellKind, MessageKey> = {
  DESSERT: 'upsell.desserts',
  DRINK: 'upsell.drinks',
  APPETIZER: 'upsell.appetizers',
};

/**
 * "You might also enjoy": shown once when the customer presses Checkout.
 * Tapping a suggestion selects it; "Yes, add to order" puts the selection in
 * the cart and continues to checkout. Skipping continues without changes.
 */
export function UpsellDialog({
  groups,
  currency,
  onAdd,
  onSkip,
  onClose,
}: {
  groups: UpsellGroup[];
  currency: string;
  onAdd: (picks: UpsellPick[]) => void;
  onSkip: () => void;
  onClose: () => void;
}): ReactElement {
  const { t } = useI18n();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const addRef = useRef<HTMLButtonElement>(null);
  const picks = groups.flatMap((group) => group.picks);
  const chosen = picks.filter((pick) => selected.has(pick.item.id));

  useEffect(() => {
    const timer = window.setTimeout(() => addRef.current?.focus(), 60);
    return () => window.clearTimeout(timer);
  }, []);

  const toggle = (id: string): void =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div
      className="absolute inset-0 z-10 flex items-end justify-center bg-scrim/70 backdrop-blur-sm sm:items-center sm:p-3"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upsell-title"
    >
      <div className="relative flex max-h-full w-full flex-col overflow-hidden rounded-t-[26px] bg-forest ring-1 ring-line sm:rounded-[22px]">
        <header className="relative shrink-0 px-5 pb-3 pt-5">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-16 start-4 h-36 w-36 rounded-full bg-gold/10 blur-3xl"
          />
          <div className="relative flex items-start justify-between gap-3">
            <div>
              <h2
                id="upsell-title"
                className="display text-2xl uppercase tracking-[0.04em] text-gold"
              >
                {t('upsell.title')}
              </h2>
              <p className="mt-1 text-sm text-cream-dim">{t('upsell.lead')}</p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('upsell.close')}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line text-cream-dim transition duration-200 ease-out hover:border-cream-faint hover:bg-forest-3 hover:text-cream"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 pb-2">
          {groups.map((group) => (
            <section key={group.kind} aria-label={t(GROUP_TITLE[group.kind])}>
              <h3 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-cream-faint">
                {t(GROUP_TITLE[group.kind])}
              </h3>
              <ul className="mt-2 grid grid-cols-2 gap-2.5">
                {group.picks.map((pick) => {
                  const isSelected = selected.has(pick.item.id);
                  return (
                    <li key={pick.item.id}>
                      <button
                        type="button"
                        onClick={() => toggle(pick.item.id)}
                        aria-pressed={isSelected}
                        aria-label={t('upsell.select', { name: pick.item.name })}
                        className={cx(
                          'group relative flex h-full w-full flex-col overflow-hidden rounded-2xl border bg-forest-2 text-start transition duration-200 ease-out',
                          isSelected
                            ? 'border-gold ring-1 ring-gold'
                            : 'border-line hover:border-cream-faint',
                        )}
                      >
                        <MealImage
                          src={pick.item.imageUrl}
                          alt=""
                          className="aspect-[4/3] w-full"
                        />
                        <span
                          className={cx(
                            'absolute end-2 top-2 flex h-7 w-7 items-center justify-center rounded-full transition duration-200 ease-out',
                            isSelected ? 'bg-gold text-forest' : 'bg-forest/85 text-cream',
                          )}
                          aria-hidden="true"
                        >
                          {isSelected ? (
                            <Check className="h-4 w-4" />
                          ) : (
                            <Plus className="h-4 w-4" />
                          )}
                        </span>
                        <span className="flex flex-1 flex-col px-3 pb-3 pt-2">
                          <span className="line-clamp-2 text-sm font-semibold leading-snug">
                            {pick.item.name}
                          </span>
                          <span className="price mt-auto pt-1.5 text-sm font-semibold text-gold-soft">
                            {formatMoney(pick.price, currency)}
                            {pick.sizeName ? (
                              <span className="ms-1 text-xs font-normal text-cream-faint">
                                · {pick.sizeName}
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>

        <footer className="shrink-0 border-t border-line/80 bg-forest-2/70 px-5 pb-5 pt-4">
          <button
            ref={addRef}
            type="button"
            onClick={() => onAdd(chosen)}
            disabled={chosen.length === 0}
            className="btn-primary h-12 w-full text-base font-bold uppercase tracking-[0.06em]"
          >
            {chosen.length > 1 ? t('upsell.addCount', { count: chosen.length }) : t('upsell.add')}
          </button>
          <button type="button" onClick={onSkip} className="btn-quiet mt-1.5 w-full">
            {t('upsell.skip')}
          </button>
        </footer>
      </div>
    </div>
  );
}
