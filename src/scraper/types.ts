/**
 * Outcome of one price check.
 *
 * Only `OK` carries a price that is safe to compare against a purchase price.
 * Every other status means "we do not know the price right now" and must never
 * be treated as a price drop (or as "no drop").
 */
export type ScrapeStatus =
  /** Page parsed and the price belongs to the requested store. */
  | 'OK'
  /** Product page loaded but the price is not shown (add to cart / sign in to see price). */
  | 'PRICE_HIDDEN'
  /** A bot-protection page (Cloudflare / Akamai) was served instead of the product. */
  | 'BOT_BLOCKED'
  /** The product page does not exist (404, removed listing, redirected away). */
  | 'NOT_FOUND'
  /** The page rendered for a different store than the one requested. */
  | 'STORE_MISMATCH'
  /** The page did not say which store it rendered for, so the price cannot be trusted. */
  | 'STORE_UNCONFIRMED'
  /** The page loaded but did not look like a product page we understand. */
  | 'PARSE_ERROR'
  /** Navigation failed (timeout, DNS, offline). */
  | 'NETWORK_ERROR'
  /** No supported browser (Edge / Chrome) could be started. */
  | 'BROWSER_UNAVAILABLE'
  /** The URL or store id passed in was not usable. */
  | 'INVALID_INPUT';

/** Where the reported price was read from, most trusted first. */
export type PriceSource = 'pricing-element' | 'data-layer' | 'json-ld' | 'product-link';

export interface ScrapeResult {
  status: ScrapeStatus;
  /** Human-readable explanation, always set when status is not OK. */
  message: string | null;

  productName: string | null;
  /** Current price in dollars for the requested store, or null when unknown. */
  price: number | null;
  /** Same price in integer cents; use this for comparisons to avoid float error. */
  priceCents: number | null;
  /** Struck-through "original" price when the item is on sale, in dollars. */
  originalPrice: number | null;
  priceSource: PriceSource | null;

  /** true / false when known, null when the page gave no stock signal. */
  inStock: boolean | null;
  /** Raw availability wording from the page, e.g. "25+ NEW IN STOCK" or "SOLD OUT". */
  stockText: string | null;

  /** Micro Center SKU (the 6-digit number printed on receipts). */
  sku: string | null;
  /** Numeric product id from the URL. */
  productId: string | null;

  /** Store the caller asked for. */
  requestedStoreId: string | null;
  /** Store the page actually rendered for, as reported by the page itself. */
  resolvedStoreId: string | null;

  /** The URL that was requested (normalized, with storeid applied). */
  url: string | null;
  /** HTTP status of the main document, when a response was received. */
  httpStatus: number | null;
  /** Non-fatal oddities worth logging, e.g. price sources that disagree. */
  warnings: string[];
  /** ISO timestamp of when the check finished. */
  checkedAt: string;
}

export interface ScraperOptions {
  /**
   * Run the browser without a visible window. Default false: Micro Center's
   * bot protection is far more likely to challenge a headless browser.
   */
  headless?: boolean;
  /** Directory for the persistent browser profile (cookies survive restarts). */
  userDataDir?: string;
  /** Browser channels to try in order. Default ['msedge', 'chrome']. */
  channels?: string[];
  /** Per-navigation timeout in ms. Default 45000. */
  navigationTimeoutMs?: number;
  /**
   * How long to wait for a bot-protection interstitial to clear by itself (or
   * be completed by the person at the keyboard in a visible window) before
   * giving up with BOT_BLOCKED. Default 20000.
   */
  challengeWaitMs?: number;
  /** Attempts for network-level failures only. Bot blocks are never retried. Default 2. */
  maxAttempts?: number;
  /** Pause between consecutive items in scrapeMany, [min, max] ms. Default [4000, 9000]. */
  delayBetweenItemsMs?: [number, number];
  /** Optional sink for diagnostic lines. */
  log?: (line: string) => void;
}

export interface ScrapeRequest {
  url: string;
  storeId: string;
}
