import { describe, expect, it } from 'vitest';
import { blankResult } from '../src/scraper/parse';
import type { ScrapeRequest, ScrapeResult } from '../src/scraper/types';
import { addDays, daysBetween, isValidDate, localDate } from '../src/tracker/dates';
import { TrackerDb } from '../src/tracker/db';
import { applyCheck, expiryDate, windowInfo } from '../src/tracker/rules';
import { DailyScheduler, shouldRun } from '../src/tracker/scheduler';
import { Tracker, type PriceChecker } from '../src/tracker/tracker';
import type { PriceDropEvent, TrackedItem } from '../src/tracker/types';

const URL_A = 'https://www.microcenter.com/product/674503/amd-ryzen-7-7800x3d';
const URL_B = 'https://www.microcenter.com/product/111222/some-gpu';

const ok = (url: string, storeId: string, cents: number, extra: Partial<ScrapeResult> = {}): ScrapeResult => ({
  ...blankResult({ url, requestedStoreId: storeId }, 'OK', null),
  productName: `Name of ${url.split('/')[4]}`,
  sku: '643718',
  price: cents / 100,
  priceCents: cents,
  inStock: true,
  resolvedStoreId: storeId,
  ...extra,
});

/** A scripted stand-in for the scraper: answers each URL from a table of prices or statuses. */
class FakeChecker implements PriceChecker {
  calls: ScrapeRequest[][] = [];
  /** Lets a test pretend results are saved later than they were read. */
  beforeDeliver: (() => void) | null = null;
  constructor(
    public answers: Record<string, number | ScrapeResult['status']>,
    private readonly clock: { now: Date },
  ) {}
  async scrapeMany(items: ScrapeRequest[], onResult?: (result: ScrapeResult, index: number) => void): Promise<ScrapeResult[]> {
    this.calls.push(items);
    const results = items.map((item) => {
      const key = Object.keys(this.answers).find((k) => item.url.includes(k));
      const answer = key ? this.answers[key] : 'NOT_FOUND';
      const result =
        typeof answer === 'number' ? ok(item.url, item.storeId, answer) : blankResult({ url: item.url, requestedStoreId: item.storeId }, answer ?? 'NOT_FOUND', 'scripted failure');
      return { ...result, checkedAt: this.clock.now.toISOString() };
    });
    this.beforeDeliver?.();
    results.forEach((result, index) => onResult?.(result, index));
    return results;
  }
}

function setup(answers: Record<string, number | ScrapeResult['status']> = {}, start = '2026-11-11T10:00:00') {
  const clock = { now: new Date(start) };
  const db = new TrackerDb(':memory:');
  const checker = new FakeChecker(answers, clock);
  const drops: PriceDropEvent[] = [];
  const tracker = new Tracker(db, checker, { now: () => clock.now, onDrop: (drop) => drops.push(drop) });
  const setDay = (iso: string) => {
    clock.now = new Date(iso);
  };
  return { clock, db, checker, drops, tracker, setDay };
}

const purchase = (items: Array<{ url: string; price: string | number }>, purchaseDate = '2026-11-11', storeId = '101') => ({ storeId, purchaseDate, items });

describe('dates', () => {
  it('adds and subtracts calendar days across month, year and DST boundaries', () => {
    expect(addDays('2026-11-11', 14)).toBe('2026-11-25');
    expect(addDays('2026-12-25', 14)).toBe('2027-01-08');
    expect(addDays('2026-03-01', 14)).toBe('2026-03-15'); // spans the US spring-forward day
    expect(addDays('2028-02-20', 14)).toBe('2028-03-05'); // leap year
    expect(daysBetween('2026-11-11', '2026-11-25')).toBe(14);
    expect(daysBetween('2026-11-25', '2026-11-11')).toBe(-14);
  });
  it('rejects dates that do not exist', () => {
    for (const bad of ['', '2026-02-30', '2026-13-01', '11/11/2026', '2026-1-1', 'today']) expect(isValidDate(bad), bad).toBe(false);
    expect(isValidDate('2028-02-29')).toBe(true);
  });
  it('uses the local calendar day', () => {
    expect(localDate(new Date(2026, 10, 11, 23, 59))).toBe('2026-11-11');
    expect(localDate(new Date(2026, 10, 12, 0, 1))).toBe('2026-11-12');
  });
});

describe('protection window', () => {
  it('matches the "Day 4 of 14 — 10 days left" wording from the brief', () => {
    const info = windowInfo('2026-11-11', expiryDate('2026-11-11'), '2026-11-15');
    expect(info).toEqual({ day: 4, totalDays: 14, daysLeft: 10, expired: false });
  });
  it('covers the purchase day through day 14, and ends on day 15', () => {
    const expires = expiryDate('2026-11-11');
    expect(windowInfo('2026-11-11', expires, '2026-11-11')).toMatchObject({ day: 0, daysLeft: 14, expired: false });
    expect(windowInfo('2026-11-11', expires, '2026-11-25')).toMatchObject({ day: 14, daysLeft: 0, expired: false });
    expect(windowInfo('2026-11-11', expires, '2026-11-26')).toMatchObject({ day: 15, daysLeft: -1, expired: true });
  });
});

describe('adding a purchase', () => {
  it('saves every row of a receipt and pins links to the store', () => {
    const { tracker } = setup();
    const result = tracker.addPurchase(purchase([{ url: `${URL_A}?storeid=029&utm=x`, price: '$359.99' }, { url: URL_B, price: 1299 }]));
    expect(result.ok).toBe(true);
    const items = tracker.listItems();
    expect(items).toHaveLength(2);
    const cpu = items.find((i) => i.productId === '674503');
    expect(cpu).toMatchObject({ productUrl: `${URL_A}?storeid=101`, purchasePriceCents: 35999, expiresAt: '2026-11-25', status: 'ACTIVE', storeLabel: 'CA - Tustin' });
    expect(items.find((i) => i.productId === '111222')?.purchasePriceCents).toBe(129900);
  });

  it('saves nothing when any row is bad, and says which rows', () => {
    const { tracker } = setup();
    const result = tracker.addPurchase(
      purchase([
        { url: URL_A, price: '359.99' },
        { url: 'https://example.com/product/1/x', price: '10' },
        { url: URL_B, price: 'free' },
        { url: URL_A, price: '359.99' },
      ]),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.rowErrors.map((e) => e.index)).toEqual([1, 2, 3]);
    expect(tracker.listItems()).toHaveLength(0);
  });

  it('rejects bad stores, future dates, and purchases already out of the window', () => {
    const { tracker } = setup();
    const row = [{ url: URL_A, price: '10' }];
    expect(tracker.addPurchase(purchase(row, '2026-11-11', '1')).ok).toBe(false);
    expect(tracker.addPurchase(purchase(row, '2026-11-12')).ok).toBe(false);
    expect(tracker.addPurchase(purchase(row, '2026-10-27')).ok).toBe(false); // expired 2026-11-10
    expect(tracker.addPurchase(purchase(row, '2026-10-28')).ok).toBe(true); // last covered day is today
    expect(tracker.addPurchase(purchase([])).ok).toBe(false);
  });

  it('reads the price paid strictly: a comma is only ever a thousands separator', () => {
    const { tracker } = setup();
    const add = (price: string | number, n: number) => tracker.addPurchase(purchase([{ url: `https://www.microcenter.com/product/${n}/x`, price }]));
    const good: Array<[string | number, number]> = [['349.99', 34999], ['$349.99', 34999], [' 1,299.99 ', 129999], ['1299', 129900], ['19.9', 1990], [59.99, 5999], ['$ 12,345.00', 1234500]];
    good.forEach(([price, cents], i) => {
      const result = add(price, 1000 + i);
      expect(result.ok, String(price)).toBe(true);
      if (result.ok) expect(result.added[0]?.purchasePriceCents, String(price)).toBe(cents);
    });
    const bad = ['349,99', '12,5', '1,2,9', '1.299,99', '', '0', '0.00', '-5', 'free', '1e3', '12.345', '1,29.99', Number.NaN, Number.POSITIVE_INFINITY];
    bad.forEach((price, i) => expect(add(price as string | number, 2000 + i).ok, String(price)).toBe(false));
  });

  it('refuses the same product twice for the same store and day, but allows another store', () => {
    const { tracker } = setup();
    expect(tracker.addPurchase(purchase([{ url: URL_A, price: '10' }])).ok).toBe(true);
    expect(tracker.addPurchase(purchase([{ url: URL_A, price: '10' }])).ok).toBe(false);
    expect(tracker.addPurchase(purchase([{ url: URL_A, price: '10' }], '2026-11-11', '025')).ok).toBe(true);
  });
});

describe('daily check', () => {
  it('records prices, flags drops, and announces each drop once', async () => {
    const { tracker, checker, drops, db, setDay } = setup({ '674503': 31999, '111222': 129900 });
    tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }, { url: URL_B, price: '1299.00' }]));

    const first = await tracker.runChecks();
    expect(first).toMatchObject({ attempted: 2, succeeded: 2, failed: 0, blocked: false });
    expect(drops).toHaveLength(1);
    expect(drops[0]).toMatchObject({ purchasePriceCents: 35999, newPriceCents: 31999, refundCents: 4000, daysLeft: 14 });

    const [cpu, gpu] = [tracker.listItems().find((i) => i.productId === '674503'), tracker.listItems().find((i) => i.productId === '111222')];
    expect(cpu).toMatchObject({ status: 'PRICE_DROPPED', currentPriceCents: 31999, lowestPriceCents: 31999, refundCents: 4000, productName: 'Name of 674503', sku: '643718' });
    expect(gpu).toMatchObject({ status: 'ACTIVE', currentPriceCents: 129900, refundCents: 0 });
    expect(tracker.listItems()[0]?.productId).toBe('674503'); // drops sort first
    expect(tracker.pendingToday()).toEqual([]);

    // Same price next day: still dropped, still checked, not announced again.
    setDay('2026-11-12T10:00:00');
    await tracker.runChecks();
    expect(checker.calls[1]).toHaveLength(2);
    expect(drops).toHaveLength(1);

    // Lower again: announced again.
    checker.answers['674503'] = 29999;
    setDay('2026-11-13T10:00:00');
    await tracker.runChecks();
    expect(drops).toHaveLength(2);
    expect(drops[1]).toMatchObject({ newPriceCents: 29999, refundCents: 6000, daysLeft: 12 });

    // Back above what was paid: no refund available now, lowest price is kept.
    checker.answers['674503'] = 36999;
    setDay('2026-11-14T10:00:00');
    await tracker.runChecks();
    const recovered = tracker.listItems().find((i) => i.productId === '674503');
    expect(recovered).toMatchObject({ status: 'ACTIVE', currentPriceCents: 36999, lowestPriceCents: 29999, refundCents: 0 });

    expect(db.listPriceLogs(cpu!.id).map((l) => l.priceCents)).toEqual([31999, 31999, 29999, 36999]);
  });

  it('never treats a failed check as a price', async () => {
    const { tracker, checker, drops, db } = setup({ '674503': 35999 });
    tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }]));
    await tracker.runChecks();

    for (const status of ['BOT_BLOCKED', 'PRICE_HIDDEN', 'STORE_MISMATCH', 'STORE_UNCONFIRMED', 'NETWORK_ERROR', 'PARSE_ERROR', 'NOT_FOUND'] as const) {
      checker.answers['674503'] = status;
      const summary = await tracker.runChecks();
      const item = tracker.listItems()[0];
      expect(summary.failed, status).toBe(1);
      expect(item, status).toMatchObject({ status: 'ACTIVE', currentPriceCents: 35999, lastCheckStatus: status, refundCents: 0 });
    }
    expect(drops).toHaveLength(0);
    expect(db.listPriceLogs(tracker.listItems()[0]!.id)).toHaveLength(1);
  });

  it('keeps an item pending until its price is actually read today', async () => {
    const { tracker, checker, setDay } = setup({ '674503': 'BOT_BLOCKED', '111222': 99900 });
    tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }, { url: URL_B, price: '999' }]));
    expect(tracker.pendingToday()).toHaveLength(2);

    expect((await tracker.runDaily()).blocked).toBe(true);
    const blockedId = tracker.listItems().find((i) => i.productId === '674503')!.id;
    expect(tracker.pendingToday()).toEqual([blockedId]);

    // The retry only goes after what is still owed.
    checker.answers['674503'] = 35999;
    await tracker.runDaily();
    expect(checker.calls[1]).toHaveLength(1);
    expect(tracker.pendingToday()).toEqual([]);
    expect(tracker.lastRunSummary()).toMatchObject({ attempted: 1, succeeded: 1 });

    // Nothing owed: a run does no work and does not overwrite the last summary.
    await tracker.runDaily();
    expect(checker.calls).toHaveLength(2);
    expect(tracker.lastRunSummary()).toMatchObject({ attempted: 1 });

    setDay('2026-11-12T08:00:00');
    expect(tracker.pendingToday()).toHaveLength(2);
  });

  it('expires items after the window and stops checking them', async () => {
    const { tracker, checker, setDay } = setup({ '674503': 31999 });
    tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }]));

    setDay('2026-11-25T10:00:00'); // day 14: still covered
    await tracker.runChecks();
    expect(tracker.listItems()[0]).toMatchObject({ status: 'PRICE_DROPPED', refundCents: 4000 });

    setDay('2026-11-26T00:05:00'); // day 15
    expect(tracker.listItems()[0]).toMatchObject({ refundCents: 0, window: { expired: true } }); // before any run
    const summary = await tracker.runChecks();
    expect(summary).toMatchObject({ expired: 1, attempted: 0 });
    expect(checker.calls).toHaveLength(1);
    expect(tracker.listItems()[0]?.status).toBe('EXPIRED');
  });

  it('keeps a price read on the last covered day even when it is saved after midnight', async () => {
    const { tracker, checker, drops, setDay } = setup({ '674503': 30000 }, '2026-11-25T23:59:00');
    tracker.addPurchase(purchase([{ url: URL_A, price: '350.00' }], '2026-11-11'));
    checker.beforeDeliver = () => setDay('2026-11-26T00:00:05'); // read at 23:59, saved just after midnight
    const summary = await tracker.runChecks();
    expect(summary).toMatchObject({ attempted: 1, succeeded: 1, expired: 0 });
    expect(drops).toHaveLength(1);
    expect(drops[0]).toMatchObject({ refundCents: 5000, daysLeft: 0 });
    const item = tracker.listItems()[0];
    expect(item).toMatchObject({ currentPriceCents: 30000, status: 'EXPIRED', refundCents: 0 }); // shown as ended once the day has turned
  });

  it('does not count a result read after the window ended as a price', async () => {
    const { tracker, checker, drops, db, setDay } = setup({ '674503': 30000 }, '2026-11-25T23:59:00');
    tracker.addPurchase(purchase([{ url: URL_A, price: '350.00' }], '2026-11-11'));
    const realScrape = checker.scrapeMany.bind(checker);
    checker.scrapeMany = async (items, onResult) => {
      setDay('2026-11-26T00:00:05'); // the page load itself ran past midnight
      return realScrape(items, onResult);
    };
    const summary = await tracker.runChecks();
    expect(summary).toMatchObject({ attempted: 0, succeeded: 0, failed: 0, expired: 1 });
    expect(drops).toHaveLength(0);
    const item = tracker.listItems()[0]!;
    expect(item).toMatchObject({ currentPriceCents: null, status: 'EXPIRED' });
    expect(db.listPriceLogs(item.id)).toHaveLength(0);
  });

  it('reopens items after the clock was wrong for a while', async () => {
    const { tracker, db, setDay } = setup({ '674503': 30000, '111222': 99900 });
    tracker.addPurchase(purchase([{ url: URL_A, price: '350.00' }, { url: URL_B, price: '999' }]));
    await tracker.runChecks();

    setDay('2027-01-01T08:00:00'); // clock jumps ahead, e.g. a dead clock battery
    expect(tracker.expireOverdue()).toBe(2);
    expect(db.listItems().every((i) => i.status === 'EXPIRED')).toBe(true);
    expect(tracker.pendingToday()).toEqual([]);

    setDay('2026-11-12T08:00:00'); // clock corrected
    expect(tracker.listItems().map((i) => i.status).sort()).toEqual(['ACTIVE', 'PRICE_DROPPED']); // shown right even before the next tick
    expect(tracker.expireOverdue()).toBe(0);
    expect(db.listItems().map((i) => i.status).sort()).toEqual(['ACTIVE', 'PRICE_DROPPED']);
    expect(tracker.listItems().find((i) => i.productId === '674503')?.refundCents).toBe(5000);
    expect(tracker.pendingToday()).toHaveLength(2);
  });

  it('checks only the requested items, and removing an item mid-run is safe', async () => {
    const { tracker, checker, db } = setup({ '674503': 35999, '111222': 99900 });
    const added = tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }, { url: URL_B, price: '999' }]));
    if (!added.ok) throw new Error('setup failed');
    const [first, second] = added.added;

    await tracker.checkItems([second!.id]);
    expect(checker.calls[0]).toEqual([{ url: `${URL_B}?storeid=101`, storeId: '101' }]);
    expect(tracker.pendingToday()).toEqual([first!.id]);

    const original = checker.scrapeMany.bind(checker);
    checker.scrapeMany = async (items, onResult) => {
      tracker.removeItem(first!.id);
      return original(items, onResult);
    };
    await expect(tracker.runChecks()).resolves.toMatchObject({ attempted: 2 });
    expect(db.getItem(first!.id)).toBeNull();
    expect(db.listPriceLogs(first!.id)).toHaveLength(0);
  });

  it('removes an item together with its price history', async () => {
    const { tracker, db } = setup({ '674503': 35999 });
    tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }]));
    await tracker.runChecks();
    const id = tracker.listItems()[0]!.id;
    expect(db.listPriceLogs(id)).toHaveLength(1);
    expect(tracker.removeItem(id)).toBe(true);
    expect(tracker.removeItem(id)).toBe(false);
    expect(db.listPriceLogs(id)).toHaveLength(0);
  });
});

describe('applyCheck', () => {
  const item: TrackedItem = {
    id: 'i1', productUrl: `${URL_A}?storeid=101`, productId: '674503', productName: 'Kept name', sku: null, storeId: '101',
    purchasePriceCents: 35999, currentPriceCents: null, lowestPriceCents: null, inStock: null, purchaseDate: '2026-11-11', expiresAt: '2026-11-25',
    status: 'ACTIVE', lastCheckedAt: null, lastAttemptAt: null, lastCheckStatus: null, lastCheckMessage: null, alertedPriceCents: null, createdAt: '2026-11-11T10:00:00.000Z',
  };
  const at = (result: ScrapeResult): ScrapeResult => ({ ...result, checkedAt: new Date(2026, 10, 12, 9, 0).toISOString() });
  it('does not flag a drop at exactly the purchase price, and keeps an existing name', () => {
    const outcome = applyCheck(item, at(ok(item.productUrl, '101', 35999)), '2026-11-12');
    expect(outcome.changes.status).toBe('ACTIVE');
    expect(outcome.drop).toBeNull();
    expect(outcome.changes.productName).toBeUndefined();
  });
  it('flags a one-cent drop', () => {
    const outcome = applyCheck(item, at(ok(item.productUrl, '101', 35998)), '2026-11-12');
    expect(outcome.changes.status).toBe('PRICE_DROPPED');
    expect(outcome.drop?.refundCents).toBe(1);
  });
  it('ignores a price that arrives after the window ended', () => {
    const late = { ...ok(item.productUrl, '101', 100), checkedAt: new Date(2026, 10, 26, 0, 30).toISOString() };
    expect(applyCheck(item, late, '2026-11-26')).toMatchObject({ changes: { status: 'EXPIRED' }, logPriceCents: null, drop: null, expired: true });
  });
  it('judges the window by when the price was read', () => {
    const lastMinute = { ...ok(item.productUrl, '101', 100), checkedAt: new Date(2026, 10, 25, 23, 59).toISOString() };
    const outcome = applyCheck(item, lastMinute, '2026-11-26');
    expect(outcome).toMatchObject({ changes: { status: 'PRICE_DROPPED' }, logPriceCents: 100, expired: false });
    expect(outcome.drop?.daysLeft).toBe(0);
  });
});

describe('scheduler', () => {
  const base = { pending: 1, attemptsToday: 0, lastAttemptAt: null, checkHour: 6, retryAfterMs: 3_600_000, maxAttemptsPerDay: 4, catchUp: false };
  it('runs when prices are owed, not before the check hour unless catching up', () => {
    expect(shouldRun({ ...base, now: new Date(2026, 10, 11, 5, 59) })).toBe(false);
    expect(shouldRun({ ...base, now: new Date(2026, 10, 11, 5, 59), catchUp: true })).toBe(true);
    expect(shouldRun({ ...base, now: new Date(2026, 10, 11, 6, 0) })).toBe(true);
    expect(shouldRun({ ...base, now: new Date(2026, 10, 11, 18, 0), pending: 0 })).toBe(false);
    expect(shouldRun({ ...base, now: new Date(2026, 10, 11, 18, 0), pending: 0, catchUp: true })).toBe(false);
  });
  it('spaces out and caps retries within a day', () => {
    const now = new Date(2026, 10, 11, 9, 0);
    expect(shouldRun({ ...base, now, attemptsToday: 1, lastAttemptAt: now.getTime() - 10 * 60_000 })).toBe(false);
    expect(shouldRun({ ...base, now, attemptsToday: 0, lastAttemptAt: now.getTime() - 10 * 60_000 })).toBe(false); // a manual check counts too
    expect(shouldRun({ ...base, now, attemptsToday: 0, lastAttemptAt: now.getTime() + 5 * 60_000 })).toBe(true); // clock moved back
    expect(shouldRun({ ...base, now, attemptsToday: 1, lastAttemptAt: now.getTime() - 61 * 60_000 })).toBe(true);
    expect(shouldRun({ ...base, now, attemptsToday: 4, lastAttemptAt: now.getTime() - 5 * 3_600_000 })).toBe(false);
  });
  it('drives the tracker: catches up on start, retries a blocked item later, then stays quiet', async () => {
    const { tracker, checker, clock } = setup({ '674503': 'BOT_BLOCKED' }, '2026-11-11T03:00:00');
    const scheduler = new DailyScheduler(tracker, { now: () => clock.now });
    expect(await scheduler.tick(true)).toBe(false); // nothing tracked yet: no run, day not "used up"

    tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }]));
    expect(await scheduler.tick(false)).toBe(false); // 3:00, before the check hour
    expect(await scheduler.tick(true)).toBe(true); // app start catches up; blocked
    clock.now = new Date('2026-11-11T07:00:00');
    checker.answers['674503'] = 35999;
    expect(await scheduler.tick(false)).toBe(true); // retried after the gap
    clock.now = new Date('2026-11-11T12:00:00');
    expect(await scheduler.tick(false)).toBe(false); // today's price is in
    clock.now = new Date('2026-11-12T06:05:00');
    expect(await scheduler.tick(false)).toBe(true); // next day
    expect(checker.calls).toHaveLength(3);
  });

  it('does not pile a scheduled run on top of a manual check that just failed', async () => {
    const { tracker, checker, clock } = setup({ '674503': 'BOT_BLOCKED' }, '2026-11-11T14:00:00');
    const scheduler = new DailyScheduler(tracker, { now: () => clock.now });
    const added = tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }]));
    if (!added.ok) throw new Error('setup failed');
    await tracker.checkItems(added.added.map((i) => i.id)); // blocked
    clock.now = new Date('2026-11-11T14:05:00');
    expect(await scheduler.tick(false)).toBe(false);
    clock.now = new Date('2026-11-11T15:01:00');
    expect(await scheduler.tick(false)).toBe(true);
    expect(checker.calls).toHaveLength(2);
  });

  it('gives up for the day on an item that never loads', async () => {
    const { tracker, checker, clock } = setup({ '674503': 'NOT_FOUND' }, '2026-11-11T06:00:00');
    tracker.addPurchase(purchase([{ url: URL_A, price: '359.99' }]));
    const scheduler = new DailyScheduler(tracker, { now: () => clock.now });
    for (let hour = 6; hour <= 23; hour++) {
      clock.now = new Date(2026, 10, 11, hour, 30);
      await scheduler.tick(false);
    }
    expect(checker.calls).toHaveLength(4);
  });
});
