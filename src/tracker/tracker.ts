import { randomUUID } from 'node:crypto';
import { parseMoneyToCents } from '../scraper/parse';
import { isValidStoreId, storeLabel } from '../scraper/stores';
import type { ScrapeRequest, ScrapeResult } from '../scraper/types';
import { InvalidInputError, normalizeProductUrl } from '../scraper/url';
import { daysBetween, isValidDate, localDate } from './dates';
import type { TrackerDb } from './db';
import { applyCheck, expiryDate, needsCheck, refundCents, statusFor, windowInfo } from './rules';
import type { AddPurchaseResult, ItemView, NewPurchaseInput, PriceDropEvent, RunSummary, TrackedItem } from './types';

/** The one thing the tracker needs from the scraper, so tests can supply a fake. */
export interface PriceChecker {
  scrapeMany(items: ScrapeRequest[], onResult?: (result: ScrapeResult, index: number) => void): Promise<ScrapeResult[]>;
}

export interface TrackerOptions {
  /** Injected clock, for tests. */
  now?: () => Date;
  /** Called after anything the UI shows has changed. */
  onChange?: () => void;
  /** Called for each newly found price drop, as soon as it has been saved. */
  onDrop?: (drop: PriceDropEvent) => void;
  /** Called once a run has finished, with what it found. */
  onRunFinished?: (summary: RunSummary) => void;
}

export const MAX_ITEMS_PER_PURCHASE = 25;
const LAST_RUN_SUMMARY = 'lastRunSummary';

// What a person may type for the price paid: 349.99, $349.99, 1,299.99. A comma
// is only a thousands separator, so "349,99" is rejected instead of being read
// as $34,999.00.
const PRICE_PAID = /^\$?\s*(\d{1,7}|\d{1,3}(,\d{3}){1,2})(\.\d{1,2})?$/;

function pricePaidToCents(raw: unknown): number | null {
  const text = typeof raw === 'number' && Number.isFinite(raw) ? raw.toFixed(2) : typeof raw === 'string' ? raw.trim() : '';
  return PRICE_PAID.test(text) ? parseMoneyToCents(text) : null;
}

export class Tracker {
  private readonly now: () => Date;
  private readonly onChange: () => void;
  private readonly onDrop: (drop: PriceDropEvent) => void;
  private readonly onRunFinished: (summary: RunSummary) => void;
  private running: Promise<RunSummary> | null = null;
  private lastAttempt: number | null = null;

  constructor(
    private readonly db: TrackerDb,
    private readonly checker: PriceChecker,
    options: TrackerOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.onChange = options.onChange ?? (() => {});
    this.onDrop = options.onDrop ?? (() => {});
    this.onRunFinished = options.onRunFinished ?? (() => {});
  }

  private today(): string {
    return localDate(this.now());
  }

  private view(item: TrackedItem, today: string): ItemView {
    return {
      ...item,
      // Shown status always follows the dates, even before the stored one catches up.
      status: statusFor(item, today),
      storeLabel: storeLabel(item.storeId),
      window: windowInfo(item.purchaseDate, item.expiresAt, today),
      refundCents: refundCents(item, today),
    };
  }

  /** Everything tracked, most urgent first: drops, then by days left, expired last. */
  listItems(): ItemView[] {
    const today = this.today();
    const rank = (item: ItemView) => (item.window.expired ? 2 : item.refundCents > 0 ? 0 : 1);
    return this.db
      .listItems()
      .map((item) => this.view(item, today))
      .sort((a, b) => rank(a) - rank(b) || a.window.daysLeft - b.window.daysLeft || a.createdAt.localeCompare(b.createdAt));
  }

  isRunning(): boolean {
    return this.running !== null;
  }

  /** When a check of any kind (scheduled, manual, after adding) last started, as epoch ms. */
  lastAttemptAt(): number | null {
    return this.lastAttempt;
  }

  /**
   * Covered items whose price has not been read yet today. This is what the
   * daily check still owes: it is empty once every item has today's price.
   */
  pendingToday(): string[] {
    const today = this.today();
    return this.db
      .listItems()
      .filter((item) => needsCheck(item, today) && (item.lastCheckedAt === null || localDate(new Date(item.lastCheckedAt)) !== today))
      .map((item) => item.id);
  }

  /** The scheduled run: checks only the items still owed a price today. */
  runDaily(): Promise<RunSummary> {
    return this.runChecks(this.pendingToday());
  }

  lastRunSummary(): RunSummary | null {
    const raw = this.db.getSetting(LAST_RUN_SUMMARY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as RunSummary;
    } catch {
      return null;
    }
  }

  /**
   * Adds everything from one receipt. All rows are validated first and nothing
   * is saved unless every row is good, so a typo never leaves half a purchase.
   */
  addPurchase(input: NewPurchaseInput): AddPurchaseResult {
    const fail = (error: string): AddPurchaseResult => ({ ok: false, error, rowErrors: [] });
    const today = this.today();

    if (!input || typeof input !== 'object') return fail('Nothing to add.');
    if (typeof input.storeId !== 'string' || !isValidStoreId(input.storeId)) return fail('Choose your store.');
    if (typeof input.purchaseDate !== 'string' || !isValidDate(input.purchaseDate)) return fail('Enter the purchase date.');
    if (daysBetween(input.purchaseDate, today) < 0) return fail('The purchase date is in the future.');
    const expiresAt = expiryDate(input.purchaseDate);
    if (daysBetween(today, expiresAt) < 0) {
      return fail(`That purchase is past its price protection window, which ended on ${expiresAt}.`);
    }
    if (!Array.isArray(input.items) || input.items.length === 0) return fail('Add at least one product.');
    if (input.items.length > MAX_ITEMS_PER_PURCHASE) return fail(`Add at most ${MAX_ITEMS_PER_PURCHASE} products at a time.`);

    const rowErrors: Array<{ index: number; message: string }> = [];
    const prepared: TrackedItem[] = [];
    const seen = new Set<string>();
    const createdAt = this.now().toISOString();

    input.items.forEach((row, index) => {
      try {
        const { url, productId } = normalizeProductUrl(typeof row?.url === 'string' ? row.url : '', input.storeId);
        const cents = pricePaidToCents(row?.price);
        if (cents === null) throw new InvalidInputError('Enter the price you paid, for example 349.99.');
        if (seen.has(productId)) throw new InvalidInputError('This product is listed twice.');
        if (this.db.hasItem(productId, input.storeId, input.purchaseDate)) {
          throw new InvalidInputError('This product is already tracked for that store and purchase date.');
        }
        seen.add(productId);
        prepared.push({
          id: randomUUID(),
          productUrl: url,
          productId,
          productName: null,
          sku: null,
          storeId: input.storeId,
          purchasePriceCents: cents,
          currentPriceCents: null,
          lowestPriceCents: null,
          inStock: null,
          purchaseDate: input.purchaseDate,
          expiresAt,
          status: 'ACTIVE',
          lastCheckedAt: null,
          lastAttemptAt: null,
          lastCheckStatus: null,
          lastCheckMessage: null,
          alertedPriceCents: null,
          createdAt,
        });
      } catch (error) {
        rowErrors.push({ index, message: error instanceof InvalidInputError ? error.message : 'This row could not be read.' });
      }
    });

    if (rowErrors.length > 0) return { ok: false, error: null, rowErrors };

    this.db.transaction(() => {
      for (const item of prepared) this.db.insertItem(item);
    });
    this.onChange();
    return { ok: true, added: prepared.map((item) => this.view(item, today)) };
  }

  removeItem(id: string): boolean {
    const removed = typeof id === 'string' && this.db.deleteItem(id);
    if (removed) this.onChange();
    return removed;
  }

  /**
   * Brings every stored status in line with today's date: items whose window
   * has ended become EXPIRED, and an item wrongly marked EXPIRED (the computer's
   * clock was ahead for a while) is reopened. Returns how many newly expired.
   */
  expireOverdue(): number {
    const today = this.today();
    const stale = this.db
      .listItems()
      .map((item) => ({ item, status: statusFor(item, today) }))
      .filter(({ item, status }) => (status === 'EXPIRED') !== (item.status === 'EXPIRED'));
    if (stale.length === 0) return 0;
    this.db.transaction(() => {
      for (const { item, status } of stale) this.db.updateItem(item.id, { status });
    });
    this.onChange();
    return stale.filter(({ status }) => status === 'EXPIRED').length;
  }

  /**
   * Checks prices. With no ids, every covered item is checked ("Check prices
   * now"); with ids, only those items.
   * Only one run happens at a time; a second call joins the one in progress.
   */
  runChecks(onlyIds?: string[]): Promise<RunSummary> {
    if (this.running) return this.running;
    const run = this.execute(onlyIds).finally(() => {
      this.running = null;
      this.onChange();
    });
    this.running = run;
    this.onChange();
    return run;
  }

  /** Checks specific items, waiting first for any run already in progress (which may not include them). */
  async checkItems(ids: string[]): Promise<RunSummary> {
    while (this.running) await this.running.catch(() => {});
    return this.runChecks(ids);
  }

  private async execute(onlyIds?: string[]): Promise<RunSummary> {
    const startedAt = this.now().toISOString();
    const startDay = this.today();
    const expired = this.expireOverdue();

    const wanted = onlyIds ? new Set(onlyIds) : null;
    const due = this.db.listItems().filter((item) => needsCheck(item, startDay) && (!wanted || wanted.has(item.id)));

    const summary: RunSummary = { startedAt, finishedAt: startedAt, expired, attempted: due.length, succeeded: 0, failed: 0, blocked: false, drops: [] };

    if (due.length > 0) {
      this.lastAttempt = this.now().getTime();
      await this.checker.scrapeMany(
        due.map((item) => ({ url: item.productUrl, storeId: item.storeId })),
        (result, index) => {
          const target = due[index];
          if (!target) return;
          // Re-read: the item may have been removed or changed while the run was in flight.
          const item = this.db.getItem(target.id);
          if (!item) return;

          const outcome = applyCheck(item, result, this.today());
          this.db.transaction(() => {
            this.db.updateItem(item.id, outcome.changes);
            if (outcome.logPriceCents !== null) {
              this.db.addPriceLog({ itemId: item.id, priceCents: outcome.logPriceCents, inStock: result.inStock, checkedAt: result.checkedAt });
            }
          });

          if (outcome.expired) {
            // The window ended before this price was read: not a price, not a failure.
            summary.expired += 1;
            summary.attempted -= 1;
            this.onChange();
            return;
          }
          if (result.status === 'OK') summary.succeeded += 1;
          else summary.failed += 1;
          if (result.status === 'BOT_BLOCKED') summary.blocked = true;
          if (outcome.drop) {
            summary.drops.push(outcome.drop);
            try {
              this.onDrop(outcome.drop);
            } catch {
              // A failing notifier must not stop the run or lose the recorded price.
            }
          }
          this.onChange();
        },
      );
    }

    summary.finishedAt = this.now().toISOString();
    if (summary.attempted > 0) this.db.setSetting(LAST_RUN_SUMMARY, JSON.stringify(summary));
    try {
      this.onRunFinished(summary);
    } catch {
      // A failing listener must not turn a finished run into a failed one.
    }
    return summary;
  }
}
