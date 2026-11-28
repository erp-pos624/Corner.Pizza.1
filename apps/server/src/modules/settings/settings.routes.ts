import { Router } from 'express';
import {
  settingsUpdateSchema,
  type DesktopReleaseDto,
  type SettingsUpdateInput,
} from '@posshope/shared';
import { env } from '../../env.js';
import { asyncHandler } from '../../lib/asyncHandler.js';
import { recordAudit } from '../../lib/audit.js';
import { toSettingsDto } from '../../lib/mappers.js';
import { getSettings } from '../../lib/settings.js';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validate } from '../../middleware/validate.js';
import { prisma } from '../../prisma.js';

export const settingsRouter = Router();
settingsRouter.use(authenticate);

settingsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const settings = await getSettings();
    res.status(200).json(toSettingsDto(settings));
  }),
);

/**
 * Windows POS installer link (DESKTOP_DOWNLOAD_URL / DESKTOP_VERSION /
 * DESKTOP_SHA256). Administrators only: it is no longer published on the
 * customer website.
 */
settingsRouter.get(
  '/desktop-release',
  authorize('settings:manage'),
  asyncHandler(async (_req, res) => {
    const release: DesktopReleaseDto = {
      available: Boolean(env.DESKTOP_DOWNLOAD_URL),
      url: env.DESKTOP_DOWNLOAD_URL ?? null,
      version: env.DESKTOP_VERSION ?? null,
      sha256: env.DESKTOP_SHA256?.toLowerCase() ?? null,
    };
    res.status(200).setHeader('cache-control', 'private, no-store').json(release);
  }),
);

settingsRouter.patch(
  '/',
  authorize('settings:manage'),
  validate({ body: settingsUpdateSchema }),
  asyncHandler(async (req, res) => {
    const input = req.body as SettingsUpdateInput;
    const existing = await getSettings();

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.restaurantSettings.update({
        where: { id: existing.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.nameAr !== undefined ? { nameAr: input.nameAr ?? null } : {}),
          ...(input.tagline !== undefined ? { tagline: input.tagline ?? null } : {}),
          ...(input.taglineAr !== undefined ? { taglineAr: input.taglineAr ?? null } : {}),
          ...(input.address !== undefined ? { address: input.address ?? null } : {}),
          ...(input.addressAr !== undefined ? { addressAr: input.addressAr ?? null } : {}),
          ...(input.phone !== undefined ? { phone: input.phone ?? null } : {}),
          ...(input.email !== undefined ? { email: input.email ?? null } : {}),
          ...(input.website !== undefined ? { website: input.website || null } : {}),
          ...(input.receiptAddress !== undefined
            ? { receiptAddress: input.receiptAddress || null }
            : {}),
          ...(input.taxRate !== undefined ? { taxRate: input.taxRate.toFixed(2) } : {}),
          ...(input.deliveryFee !== undefined ? { deliveryFee: input.deliveryFee } : {}),
          ...(input.maxCashierDiscountPct !== undefined
            ? { maxCashierDiscountPct: input.maxCashierDiscountPct.toFixed(2) }
            : {}),
          ...(input.receiptFooter !== undefined
            ? { receiptFooter: input.receiptFooter ?? null }
            : {}),
          ...(input.receiptFooterAr !== undefined
            ? { receiptFooterAr: input.receiptFooterAr ?? null }
            : {}),
          ...(input.currency !== undefined ? { currency: input.currency.toUpperCase() } : {}),
          ...(input.stockPolicy !== undefined ? { stockPolicy: input.stockPolicy } : {}),
        },
      });

      await recordAudit(
        {
          action: 'settings.updated',
          entityType: 'RestaurantSettings',
          entityId: row.id,
          before: {
            taxRate: existing.taxRate.toString(),
            deliveryFee: existing.deliveryFee.toString(),
            maxCashierDiscountPct: existing.maxCashierDiscountPct.toString(),
          },
          after: {
            taxRate: row.taxRate.toString(),
            deliveryFee: row.deliveryFee.toString(),
            maxCashierDiscountPct: row.maxCashierDiscountPct.toString(),
          },
          userId: req.user!.id,
        },
        tx,
      );
      return row;
    });

    res.status(200).json(toSettingsDto(updated));
  }),
);
