import type { ScrapeResult } from '../scraper/types';
import { addDays, daysBetween, localDate } from './dates';
import type { ItemStatus, PriceDropEvent, TrackedItem, WindowInfo } from './types';

/**
 * The tracking rules, as pure functions: given an item, today's date and a
 * check result, what changes? No database, clock or network in here.
 */

/** Length of the price protection window in days after the purchase day. */
export const PROTECTION_DAYS = 14;

export function expiryDate(purchaseDate: string): string {
  return addDays(purchaseDate, PROTECTION_DAYS);
}

export function windowInfo(purchaseDate: string, expiresAt: string, today: string): WindowInfo {
  const totalDays = daysBetween(purchaseDate, expiresAt);
  const day = daysBetween(purchaseDate, today);
  const daysLeft = daysBetween(today, expiresAt);
  return { day, totalDays, daysLeft, expired: daysLeft < 0 };
}

export function isExpired(item: Pick<TrackedItem, 'expiresAt'>, today: string): boolean {
  return daysBetween(today, item.expiresAt) < 0;
}

/**
 * Items that still need a daily check: anything covered today. Expiry is always
 * worked out from the dates, never from the stored status, so a clock that was
 * briefly wrong cannot end an item's protection for good.
 */
export function needsCheck(item: Pick<TrackedItem, 'expiresAt'>, today: string): boolean {
  return !isExpired(item, today);
}

/** The status an item should have on a given day, from its dates and last price. */
export function statusFor(item: Pick<TrackedItem, 'expiresAt' | 'purchasePriceCents' | 'currentPriceCents'>, today: string): ItemStatus {
  if (isExpired(item, today)) return 'EXPIRED';
  return item.currentPriceCents !== null && item.currentPriceCents < item.purchasePriceCents ? 'PRICE_DROPPED' : 'ACTIVE';
}

/** Refund the person could claim right now, in cents (0 when there is none). */
export function refundCents(item: Pick<TrackedItem, 'purchasePriceCents' | 'currentPriceCents' | 'expiresAt'>, today: string): number {
  if (item.currentPriceCents === null || isExpired(item, today)) return 0;
  return Math.max(0, item.purchasePriceCents - item.currentPriceCents);
}

export interface CheckOutcome {
  /** Fields to write back to the item. */
  changes: Partial<TrackedItem>;
  /** A price point to append to the history, when a price was read. */
  logPriceCents: number | null;
  /** Set when this check found a drop that has not been announced yet. */
  drop: PriceDropEvent | null;
  /** True when the result was ignored because the window had already ended when the price was read. */
  expired: boolean;
}

/** The local day a result was read on; falls back to `today` if its timestamp is unusable. */
function readDay(result: ScrapeResult, today: string): string {
  const at = new Date(result.checkedAt);
  return Number.isNaN(at.getTime()) ? today : localDate(at);
}

/**
 * Applies one check result to one item.
 *
 *  - Only an OK result carries a price. Anything else records why the check
 *    failed and leaves the price, status and history untouched.
 *  - Below the purchase price -> PRICE_DROPPED. Back at or above it -> ACTIVE
 *    again, because a refund is claimed against the price on the day you ask.
 *  - A drop is announced once per new low: a further drop announces again, the
 *    same price on the next day does not.
 */
export function applyCheck(item: TrackedItem, result: ScrapeResult, today: string): CheckOutcome {
  const changes: Partial<TrackedItem> = {
    lastAttemptAt: result.checkedAt,
    lastCheckStatus: result.status,
    lastCheckMessage: result.message ?? (result.warnings.length > 0 ? result.warnings.join(' ') : null),
  };

  // Judge the window by the day the price was read, not the day the result is
  // being saved: a price read at 23:59 on the last day still counts.
  if (isExpired(item, readDay(result, today))) {
    return { changes: { status: 'EXPIRED' }, logPriceCents: null, drop: null, expired: true };
  }

  if (result.status !== 'OK' || result.priceCents === null) {
    return { changes, logPriceCents: null, drop: null, expired: false };
  }

  const price = result.priceCents;
  const status: ItemStatus = price < item.purchasePriceCents ? 'PRICE_DROPPED' : 'ACTIVE';

  changes.currentPriceCents = price;
  changes.lowestPriceCents = item.lowestPriceCents === null ? price : Math.min(item.lowestPriceCents, price);
  changes.inStock = result.inStock;
  changes.lastCheckedAt = result.checkedAt;
  changes.status = status;
  if (!item.productName && result.productName) changes.productName = result.productName;
  if (!item.sku && result.sku) changes.sku = result.sku;

  let drop: PriceDropEvent | null = null;
  const alreadyAnnounced = item.alertedPriceCents !== null && price >= item.alertedPriceCents;
  if (status === 'PRICE_DROPPED' && !alreadyAnnounced) {
    changes.alertedPriceCents = price;
    drop = {
      itemId: item.id,
      productName: changes.productName ?? item.productName,
      productUrl: item.productUrl,
      storeId: item.storeId,
      purchasePriceCents: item.purchasePriceCents,
      newPriceCents: price,
      refundCents: item.purchasePriceCents - price,
      daysLeft: Math.max(0, daysBetween(today, item.expiresAt)),
      expiresAt: item.expiresAt,
    };
  }
  if (status === 'ACTIVE' && item.alertedPriceCents !== null) {
    // Price recovered; a later drop to the old low should be announced again.
    changes.alertedPriceCents = null;
  }

  return { changes, logPriceCents: price, drop, expired: false };
}
