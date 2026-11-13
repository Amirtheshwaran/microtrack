import { localDate } from './dates';
import type { RunSummary } from './types';

/** What the scheduler needs from the tracker. */
export interface DailyJob {
  /** Ids of covered items whose price has not been read yet today. */
  pendingToday(): string[];
  isRunning(): boolean;
  /** Checks the pending items. */
  runDaily(): Promise<RunSummary>;
  /** When a check of any kind last started (epoch ms), including manual ones. */
  lastAttemptAt(): number | null;
  expireOverdue(): number;
}

export interface SchedulerOptions {
  /** Local hour (0-23) after which the day's check may run. Default 6. */
  checkHour?: number;
  /** How often to look at the clock. Default every 5 minutes. */
  tickMs?: number;
  /** Minimum gap between attempts on the same day. Default 1 hour. */
  retryAfterMs?: number;
  /** Most scheduled attempts in one day, so a listing that never loads is not hammered. Default 4. */
  maxAttemptsPerDay?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

/**
 * Decides whether a scheduled check should start now.
 *
 *  - Only when some item still has no price for today.
 *  - Not before `checkHour`, unless `catchUp` is set (used when the app starts:
 *    if it was closed at 6:00 it should still check today, whatever the time).
 *  - At least `retryAfterMs` after the last check of any kind (scheduled or
 *    started by the person), and at most `maxAttemptsPerDay` scheduled runs a day.
 */
export function shouldRun(input: {
  now: Date;
  pending: number;
  attemptsToday: number;
  lastAttemptAt: number | null;
  checkHour: number;
  retryAfterMs: number;
  maxAttemptsPerDay: number;
  catchUp: boolean;
}): boolean {
  if (input.pending <= 0) return false;
  if (!input.catchUp && input.now.getHours() < input.checkHour) return false;
  if (input.attemptsToday >= input.maxAttemptsPerDay) return false;
  if (input.lastAttemptAt !== null) {
    const since = input.now.getTime() - input.lastAttemptAt;
    // A negative gap means the clock was moved back; do not let that block checks.
    if (since >= 0 && since < input.retryAfterMs) return false;
  }
  return true;
}

/**
 * Runs the daily check while the app is open. The schedule is checked against
 * the wall clock on every tick rather than with one long timer, so it survives
 * the computer sleeping through 6:00.
 */
export class DailyScheduler {
  private timer: NodeJS.Timeout | null = null;
  private attemptsDay = '';
  private attemptsToday = 0;
  private readonly checkHour: number;
  private readonly tickMs: number;
  private readonly retryAfterMs: number;
  private readonly maxAttemptsPerDay: number;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;

  constructor(
    private readonly job: DailyJob,
    options: SchedulerOptions = {},
  ) {
    const hour = options.checkHour ?? 6;
    this.checkHour = Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 6;
    this.tickMs = options.tickMs ?? 5 * 60_000;
    this.retryAfterMs = options.retryAfterMs ?? 60 * 60_000;
    this.maxAttemptsPerDay = Math.max(1, options.maxAttemptsPerDay ?? 4);
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => {});
  }

  /** Starts ticking, and catches up on today's check straight away if it has not run. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(false), this.tickMs);
    void this.tick(true);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look at the clock. Returns true when a check was run. Exposed for tests. */
  async tick(catchUp: boolean): Promise<boolean> {
    try {
      // Countdown badges and EXPIRED status should roll over at midnight even
      // if the day's price check is hours away.
      this.job.expireOverdue();

      if (this.job.isRunning()) return false;
      const now = this.now();
      const day = localDate(now);
      if (day !== this.attemptsDay) {
        this.attemptsDay = day;
        this.attemptsToday = 0;
      }

      const due = shouldRun({
        now,
        pending: this.job.pendingToday().length,
        attemptsToday: this.attemptsToday,
        lastAttemptAt: this.job.lastAttemptAt(),
        checkHour: this.checkHour,
        retryAfterMs: this.retryAfterMs,
        maxAttemptsPerDay: this.maxAttemptsPerDay,
        catchUp,
      });
      if (!due) return false;

      this.attemptsToday += 1;
      this.log('Starting the daily price check.');
      const summary = await this.job.runDaily();
      this.log(
        `Daily check finished: ${summary.succeeded}/${summary.attempted} read, ${summary.drops.length} drop(s), ${summary.expired} expired${summary.blocked ? ', stopped by bot protection' : ''}.`,
      );
      return true;
    } catch (error) {
      this.log(`Daily check failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
