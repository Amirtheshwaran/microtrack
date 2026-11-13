import * as fs from 'node:fs';
import * as path from 'node:path';
import { BrowserUnavailableError, firstLine, sleep, type PageLoader } from './loader';
import { blankResult, parseProductPage } from './parse';
import { PlaywrightPageLoader } from './playwright-loader';
import type { ScrapeRequest, ScrapeResult, ScraperOptions } from './types';
import { InvalidInputError, normalizeProductUrl } from './url';

const DEFAULTS = {
  navigationTimeoutMs: 45_000,
  challengeWaitMs: 20_000,
  maxAttempts: 2,
  delayBetweenItemsMs: [4_000, 9_000] as [number, number],
};

/**
 * Checks Micro Center product prices for a specific store.
 *
 * How it stays on the right side of the site's bot protection:
 *  - One page at a time, seconds apart, a handful of pages per day.
 *  - It does not spoof fingerprints or solve challenges. When a verification
 *    page appears the loader waits for it to clear (the person can complete it
 *    in the visible window); otherwise the result is BOT_BLOCKED and the rest
 *    of the batch is skipped instead of retried.
 */
export class MicroCenterScraper {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly loader: PageLoader;
  private readonly opts: {
    navigationTimeoutMs: number;
    challengeWaitMs: number;
    maxAttempts: number;
    delayBetweenItemsMs: [number, number];
    log: (line: string) => void;
  };

  /**
   * @param loader How pages are fetched. Defaults to driving installed Edge /
   *   Chrome through Playwright; the desktop app passes its own window loader.
   */
  constructor(options: ScraperOptions = {}, loader?: PageLoader) {
    this.opts = {
      navigationTimeoutMs: options.navigationTimeoutMs ?? DEFAULTS.navigationTimeoutMs,
      challengeWaitMs: options.challengeWaitMs ?? DEFAULTS.challengeWaitMs,
      maxAttempts: Math.max(1, options.maxAttempts ?? DEFAULTS.maxAttempts),
      delayBetweenItemsMs: options.delayBetweenItemsMs ?? DEFAULTS.delayBetweenItemsMs,
      log: options.log ?? (() => {}),
    };
    this.loader =
      loader ?? new PlaywrightPageLoader({ headless: options.headless, userDataDir: options.userDataDir, channels: options.channels });
  }

  /** Check one product. Never throws; failures come back as a status. */
  scrape(url: string, storeId: string): Promise<ScrapeResult> {
    return this.enqueue(() => this.scrapeOne(url, storeId));
  }

  /**
   * Check several products one after another with a pause between them.
   * If the site starts blocking, the remaining items are skipped rather than
   * hammering it; they come back as BOT_BLOCKED so the caller can retry later.
   */
  scrapeMany(items: ScrapeRequest[], onResult?: (result: ScrapeResult, index: number) => void): Promise<ScrapeResult[]> {
    return this.enqueue(async () => {
      const results: ScrapeResult[] = [];
      let blocked = false;
      let loadedAny = false;
      for (const [index, item] of items.entries()) {
        let result: ScrapeResult;
        if (blocked) {
          // Still tell bad links apart from skipped ones; this touches no network.
          result =
            this.validate(item.url, item.storeId).invalid ??
            blankResult(
              { url: item.url, requestedStoreId: item.storeId },
              'BOT_BLOCKED',
              'Skipped: an earlier item in this run was blocked by bot protection.',
            );
        } else {
          if (loadedAny) await sleep(this.randomDelay());
          result = await this.scrapeOne(item.url, item.storeId);
          if (result.status !== 'INVALID_INPUT') loadedAny = true;
          if (result.status === 'BOT_BLOCKED') blocked = true;
        }
        results.push(result);
        try {
          onResult?.(result, index);
        } catch (error) {
          this.opts.log(`onResult callback threw: ${firstLine(error)}`);
        }
      }
      return results;
    });
  }

  /** Waits for checks already queued to finish, then releases the browser. */
  async close(): Promise<void> {
    await this.queue.catch(() => {});
    await this.loader.close().catch(() => {});
  }

  /** Releases the browser immediately; checks in flight end with an error status. */
  async abort(): Promise<void> {
    await this.loader.close().catch(() => {});
  }

  private validate(inputUrl: string, storeId: string): { invalid: ScrapeResult } | { invalid: null; url: string; productId: string } {
    try {
      return { invalid: null, ...normalizeProductUrl(inputUrl, storeId) };
    } catch (error) {
      const message = error instanceof InvalidInputError ? error.message : `Invalid input: ${firstLine(error)}`;
      return {
        invalid: blankResult(
          { url: typeof inputUrl === 'string' ? inputUrl : null, requestedStoreId: typeof storeId === 'string' ? storeId : null },
          'INVALID_INPUT',
          message,
        ),
      };
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => {});
    return run;
  }

  private randomDelay(): number {
    const [min, max] = this.opts.delayBetweenItemsMs;
    return Math.round(min + Math.random() * Math.max(0, max - min));
  }

  private async scrapeOne(inputUrl: string, storeId: string): Promise<ScrapeResult> {
    const checked = this.validate(inputUrl, storeId);
    if (checked.invalid) return checked.invalid;
    const { url, productId } = checked;
    const ctx = { url, requestedStoreId: storeId, expectedProductId: productId, httpStatus: null as number | null };

    let lastError = '';
    for (let attempt = 1; attempt <= this.opts.maxAttempts; attempt++) {
      try {
        const page = await this.loader.load(url, storeId, {
          navigationTimeoutMs: this.opts.navigationTimeoutMs,
          challengeWaitMs: this.opts.challengeWaitMs,
          log: this.opts.log,
        });
        saveDebugHtml(page.html, productId, storeId, this.opts.log);
        const result = parseProductPage(page.html, { ...ctx, httpStatus: page.httpStatus });
        if (result.status === 'PARSE_ERROR' && !isProductPath(page.finalUrl, productId)) {
          return {
            ...result,
            status: 'NOT_FOUND',
            message: `The product link redirected to ${page.finalUrl}; the listing may have been removed.`,
          };
        }
        return result;
      } catch (error) {
        if (error instanceof BrowserUnavailableError) {
          return blankResult(ctx, 'BROWSER_UNAVAILABLE', `${firstLine(error)}.`);
        }
        lastError = firstLine(error);
        this.opts.log(`Attempt ${attempt}/${this.opts.maxAttempts} failed for ${url}: ${lastError}`);
        if (attempt < this.opts.maxAttempts) await sleep(3_000 * attempt);
      }
    }
    return blankResult(ctx, 'NETWORK_ERROR', `Could not load the page: ${lastError}`);
  }
}

/**
 * Set MICROTRACK_SAVE_HTML to a folder to keep a copy of every page that was
 * parsed. Useful for diagnosing a layout change and for making test fixtures.
 */
function saveDebugHtml(html: string, productId: string, storeId: string, log: (line: string) => void): void {
  const dir = process.env['MICROTRACK_SAVE_HTML'];
  if (!dir || !html) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `product-${productId}-store${storeId}.html`);
    fs.writeFileSync(file, html, 'utf8');
    log(`Saved page HTML to ${file}`);
  } catch (error) {
    log(`Could not save page HTML: ${firstLine(error)}`);
  }
}

function isProductPath(candidate: string, productId: string): boolean {
  try {
    const parsed = new URL(candidate);
    return /(^|\.)microcenter\.com$/i.test(parsed.hostname) && new RegExp(`^/product/${productId}(/|$)`).test(parsed.pathname);
  } catch {
    return false;
  }
}

/** Convenience for one-off checks: starts a browser, checks one product, shuts down. */
export async function scrapeProduct(url: string, storeId: string, options: ScraperOptions = {}, loader?: PageLoader): Promise<ScrapeResult> {
  const scraper = new MicroCenterScraper(options, loader);
  try {
    return await scraper.scrape(url, storeId);
  } finally {
    await scraper.close();
  }
}
