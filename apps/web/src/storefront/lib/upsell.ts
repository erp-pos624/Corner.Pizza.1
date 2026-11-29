import type { MenuKind, PublicMenuDto, PublicMenuItemDto } from '@posshope/shared';

/** The groups offered at checkout, in display order. */
export const UPSELL_KINDS = [
  'DESSERT',
  'DRINK',
  'APPETIZER',
] as const satisfies readonly MenuKind[];
export type UpsellKind = (typeof UPSELL_KINDS)[number];

export interface UpsellPick {
  item: PublicMenuItemDto;
  /** Default size for sized items, so one tap adds a sensible choice. */
  sizeId: string | null;
  sizeName: string | null;
  price: string;
}

export interface UpsellGroup {
  kind: UpsellKind;
  picks: UpsellPick[];
}

function defaultSize(item: PublicMenuItemDto): {
  sizeId: string | null;
  sizeName: string | null;
  price: string;
} {
  if (!item.hasSizes || item.sizes.length === 0) {
    return { sizeId: null, sizeName: null, price: item.basePrice };
  }
  const size = item.sizes.find((candidate) => candidate.isDefault) ?? item.sizes[0]!;
  return { sizeId: size.id, sizeName: size.name, price: size.price };
}

/**
 * Suggestions for the checkout upsell: available desserts, drinks and
 * appetizers not already in the cart, best sellers first, then featured
 * items, then menu order. Groups with nothing to offer are left out.
 */
export function pickUpsell(
  menu: Pick<PublicMenuDto, 'items' | 'popularItemIds'>,
  inCart: ReadonlySet<string>,
  perKind = 2,
): UpsellGroup[] {
  const popularity = new Map(menu.popularItemIds.map((id, index) => [id, index]));
  const rank = (item: PublicMenuItemDto): number =>
    popularity.get(item.id) ??
    (item.isFeatured ? menu.popularItemIds.length : Number.MAX_SAFE_INTEGER);

  return UPSELL_KINDS.map((kind) => {
    const candidates = menu.items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.kind === kind && !item.isSoldOut && !inCart.has(item.id))
      .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
      .slice(0, perKind);
    return {
      kind,
      picks: candidates.map(({ item }) => ({ item, ...defaultSize(item) })),
    };
  }).filter((group) => group.picks.length > 0);
}
