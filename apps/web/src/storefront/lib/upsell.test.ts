import { describe, expect, it } from 'vitest';
import type { MenuKind, PublicMenuItemDto } from '@posshope/shared';
import { pickUpsell } from './upsell';

function item(
  id: string,
  kind: MenuKind,
  extra: Partial<PublicMenuItemDto> = {},
): PublicMenuItemDto {
  return {
    id,
    sku: id,
    name: id,
    nameEn: id,
    nameAr: null,
    description: null,
    descriptionEn: null,
    descriptionAr: null,
    imageUrl: null,
    categoryId: kind,
    kind,
    basePrice: '50.00',
    prepMinutes: 5,
    isFeatured: false,
    hasSizes: false,
    taxInclusive: true,
    sizes: [],
    isSoldOut: false,
    soldOutReason: null,
    ingredients: [],
    ...extra,
  };
}

const items = [
  item('margherita', 'PIZZA'),
  item('tiramisu', 'DESSERT'),
  item('cheesecake', 'DESSERT', { isFeatured: true }),
  item('blueberry', 'DESSERT'),
  item('cola', 'DRINK', {
    hasSizes: true,
    sizes: [
      {
        id: 'can',
        name: 'Can',
        nameEn: 'Can',
        nameAr: null,
        price: '25.00',
        isDefault: false,
        sortOrder: 0,
      },
      {
        id: 'big',
        name: '1L',
        nameEn: '1L',
        nameAr: null,
        price: '40.00',
        isDefault: true,
        sortOrder: 1,
      },
    ],
  }),
  item('water', 'DRINK', { isSoldOut: true }),
  item('fries', 'APPETIZER'),
  item('wings', 'APPETIZER'),
];

describe('pickUpsell', () => {
  it('offers desserts, drinks and appetizers in that order, two each at most', () => {
    const groups = pickUpsell({ items, popularItemIds: [] }, new Set());
    expect(groups.map((group) => group.kind)).toEqual(['DESSERT', 'DRINK', 'APPETIZER']);
    expect(groups[0]!.picks).toHaveLength(2);
  });

  it('puts best sellers first, then featured items, then menu order', () => {
    const groups = pickUpsell({ items, popularItemIds: ['blueberry'] }, new Set());
    expect(groups[0]!.picks.map((pick) => pick.item.id)).toEqual(['blueberry', 'cheesecake']);
  });

  it('skips sold-out items and anything already in the cart', () => {
    const groups = pickUpsell({ items, popularItemIds: [] }, new Set(['fries']));
    const drinks = groups.find((group) => group.kind === 'DRINK')!;
    expect(drinks.picks.map((pick) => pick.item.id)).toEqual(['cola']);
    const appetizers = groups.find((group) => group.kind === 'APPETIZER')!;
    expect(appetizers.picks.map((pick) => pick.item.id)).toEqual(['wings']);
  });

  it('adds sized items at their default size and price', () => {
    const cola = pickUpsell({ items, popularItemIds: [] }, new Set()).find(
      (group) => group.kind === 'DRINK',
    )!.picks[0]!;
    expect(cola).toMatchObject({ sizeId: 'big', sizeName: '1L', price: '40.00' });
  });

  it('leaves out a group with nothing to offer', () => {
    const groups = pickUpsell(
      { items: items.filter((entry) => entry.kind !== 'APPETIZER'), popularItemIds: [] },
      new Set(),
    );
    expect(groups.map((group) => group.kind)).toEqual(['DESSERT', 'DRINK']);
  });
});
