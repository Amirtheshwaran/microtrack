import type { ScrapeStatus } from '../scraper/types';

export type ItemStatus = 'ACTIVE' | 'PRICE_DROPPED' | 'EXPIRED';

/** One purchased product being watched. Money is in integer cents throughout. */
export interface TrackedItem {
  id: string;
  /** Normalized product link, already pinned to the store. */
  productUrl: string;
  productId: string;
  /** Filled in by the first successful check. */
  productName: string | null;
  sku: string | null;
  storeId: string;
  purchasePriceCents: number;
  /** Latest price read from the store page; null until the first successful check. */
  currentPriceCents: number | null;
  lowestPriceCents: number | null;
  inStock: boolean | null;
  /** Local calendar day of purchase, YYYY-MM-DD. */
  purchaseDate: string;
  /** Last calendar day the item is still covered, YYYY-MM-DD. */
  expiresAt: string;
  status: ItemStatus;
  /** When a price was last read successfully (ISO timestamp). */
  lastCheckedAt: string | null;
  /** When a check was last attempted, successful or not (ISO timestamp). */
  lastAttemptAt: string | null;
  /** Outcome of the last attempt. */
  lastCheckStatus: ScrapeStatus | null;
  lastCheckMessage: string | null;
  /** Lowest price an alert has already been raised for, so the same drop is not announced twice. */
  alertedPriceCents: number | null;
  createdAt: string;
}

export interface PriceLogEntry {
  itemId: string;
  priceCents: number;
  inStock: boolean | null;
  checkedAt: string;
}

/** A price drop worth telling the person about. */
export interface PriceDropEvent {
  itemId: string;
  productName: string | null;
  productUrl: string;
  storeId: string;
  purchasePriceCents: number;
  newPriceCents: number;
  refundCents: number;
  daysLeft: number;
  expiresAt: string;
}

/** Where an item stands in its protection window on a given day. */
export interface WindowInfo {
  /** Days since purchase; 0 on the purchase day. */
  day: number;
  totalDays: number;
  /** Days remaining including today's; 0 on the last covered day, negative once over. */
  daysLeft: number;
  expired: boolean;
}

/** What the UI shows for one item. */
export interface ItemView extends TrackedItem {
  storeLabel: string;
  window: WindowInfo;
  /** Purchase price minus current price when that is positive and the item is still covered; otherwise 0. */
  refundCents: number;
}

export interface NewPurchaseInput {
  storeId: string;
  purchaseDate: string;
  items: Array<{ url: string; price: string | number }>;
}

export type AddPurchaseResult =
  | { ok: true; added: ItemView[] }
  | { ok: false; error: string | null; rowErrors: Array<{ index: number; message: string }> };

export interface RunSummary {
  startedAt: string;
  finishedAt: string;
  /** Items whose window ended and were marked EXPIRED in this run. */
  expired: number;
  attempted: number;
  succeeded: number;
  failed: number;
  /** True when bot protection stopped the run before every item was checked. */
  blocked: boolean;
  drops: PriceDropEvent[];
}
