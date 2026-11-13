import { createHash } from 'node:crypto';
import { daysBetween, localDate } from '../tracker/dates';
import type { AlertChannel, StoredAlert, TrackerDb } from '../tracker/db';
import type { PriceDropEvent } from '../tracker/types';
import { sendDiscord, sendEmail, type FetchLike } from './channels';
import type { ChannelConfig } from './settings';

export interface NotifierOptions {
  channels: () => ChannelConfig;
  fetch: FetchLike;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface TestResult {
  discord: string;
  email: string;
}

interface ChannelHealth {
  /** Consecutive failed sends. */
  failures: number;
  /** Do not try again before this time (epoch ms). */
  retryAt: number;
  error: string | null;
}

const CHANNELS: AlertChannel[] = ['discord', 'email'];
const CHANNEL_NAME: Record<AlertChannel, string> = { discord: 'Discord', email: 'Email' };
/** Discord accepts 10 embeds per message; emails are kept to a readable length. */
const BATCH_SIZE: Record<AlertChannel, number> = { discord: 10, email: 25 };
const FIRST_RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 6 * 60 * 60_000;

/**
 * Delivers price-drop alerts through Discord and email.
 *
 * Alerts are written to the database the moment a drop is found and only
 * marked sent once the service accepts them, so a drop found while offline (or
 * just before the app is closed) is still delivered on a later attempt.
 *
 * An alert is never abandoned while its refund can still be claimed: after a
 * failure the channel is retried with a growing delay (5 minutes up to 6
 * hours) until it works or the protection window ends.
 */
export class Notifier {
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private flushing: Promise<void> | null = null;
  private rerun = false;
  private readonly health: Record<AlertChannel, ChannelHealth> = {
    discord: { failures: 0, retryAt: 0, error: null },
    email: { failures: 0, retryAt: 0, error: null },
  };

  constructor(
    private readonly db: TrackerDb,
    private readonly options: NotifierOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => {});
  }

  /** Current delivery problems, one line per channel that is failing; null when all is well. */
  lastDeliveryError(): string | null {
    const lines = CHANNELS.filter((channel) => this.health[channel].error).map((channel) => `${CHANNEL_NAME[channel]}: ${this.health[channel].error}`);
    return lines.length > 0 ? lines.join(' ') : null;
  }

  /** Records a drop for delivery on every channel that is set up right now. Does not send. */
  enqueue(drop: PriceDropEvent): void {
    const config = this.options.channels();
    this.db.addAlert({
      itemId: drop.itemId,
      payload: JSON.stringify(drop),
      createdAt: this.now().toISOString(),
      discord: config.discordWebhook ? 'pending' : 'skipped',
      email: config.email ? 'pending' : 'skipped',
    });
  }

  /** Call after settings change: a fixed webhook or key should be tried now, not after the retry delay. */
  settingsChanged(): void {
    for (const channel of CHANNELS) this.health[channel] = { failures: 0, retryAt: 0, error: null };
  }

  /**
   * Tries to send everything still waiting. Safe to call often. A call made
   * while a send is in flight triggers one more pass afterwards, so nothing
   * queued in the meantime is left waiting. Never rejects.
   */
  flush(): Promise<void> {
    if (this.flushing) {
      this.rerun = true;
      return this.flushing;
    }
    const run = (async () => {
      do {
        this.rerun = false;
        try {
          for (const channel of CHANNELS) await this.deliverChannel(channel);
        } catch (error) {
          // For example the database was closed because the app is quitting.
          this.log(`Alert delivery stopped: ${error instanceof Error ? error.message : String(error)}`);
          this.rerun = false;
        }
      } while (this.rerun);
    })().finally(() => {
      this.flushing = null;
    });
    this.flushing = run;
    return run;
  }

  /** Resolves when no send is in flight. Used to let a send finish before the app closes. */
  idle(): Promise<void> {
    return this.flushing ?? Promise.resolve();
  }

  private send(channel: AlertChannel, config: ChannelConfig, drops: PriceDropEvent[], key: string): Promise<void> {
    if (channel === 'discord') {
      if (!config.discordWebhook) throw new Error('Discord is not set up.');
      return sendDiscord(this.options.fetch, config.discordWebhook, drops);
    }
    if (!config.email) throw new Error('Email is not set up.');
    return sendEmail(this.options.fetch, config.email, drops, key);
  }

  private async deliverChannel(channel: AlertChannel): Promise<void> {
    const waiting = this.db.listPendingAlerts(channel);
    const health = this.health[channel];
    // Settings are read here, per channel, so a fix saved mid-flush is picked up.
    const config = this.options.channels();
    const configured = channel === 'discord' ? config.discordWebhook !== null : config.email !== null;
    if (!configured || waiting.length === 0) {
      if (!configured) health.error = null;
      for (const alert of configured ? [] : waiting) this.db.setAlertState(alert.id, channel, 'skipped', null);
      return;
    }

    const today = localDate(this.now());
    const ready: Array<{ alert: StoredAlert; drop: PriceDropEvent }> = [];
    for (const alert of waiting) {
      const stored = parseDrop(alert.payload);
      // No point announcing a refund that can no longer be claimed.
      if (!stored || stored.expiresAt < today) {
        this.db.setAlertState(alert.id, channel, 'skipped', null);
        continue;
      }
      // The alert may be going out days after the drop was found: say how long is left now.
      ready.push({ alert, drop: { ...stored, daysLeft: Math.max(0, daysBetween(today, stored.expiresAt)) } });
    }
    if (ready.length === 0) return;
    if (this.now().getTime() < health.retryAt) return;

    // Each batch is recorded as soon as it is accepted, so a failure part-way
    // through never causes the batches before it to be sent again.
    for (let start = 0; start < ready.length; start += BATCH_SIZE[channel]) {
      const batch = ready.slice(start, start + BATCH_SIZE[channel]);
      const key = createHash('sha256').update(`${channel}:${batch.map((entry) => entry.alert.id).join(',')}`).digest('hex').slice(0, 40);
      try {
        await this.send(channel, config, batch.map((entry) => entry.drop), key);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        health.failures += 1;
        health.retryAt = this.now().getTime() + Math.min(FIRST_RETRY_MS * 2 ** (health.failures - 1), MAX_RETRY_MS);
        health.error = message;
        this.log(`Could not send alerts by ${channel}: ${message}`);
        for (const { alert } of batch) {
          this.db.bumpAlertAttempts(alert.id, channel);
          this.db.setAlertState(alert.id, channel, 'pending', message);
        }
        return;
      }
      for (const { alert } of batch) this.db.setAlertState(alert.id, channel, 'sent', null);
      health.failures = 0;
      health.retryAt = 0;
      health.error = null;
      this.log(`Sent ${batch.length} alert(s) by ${channel}.`);
    }
  }

  /** Sends a sample alert straight away so the person can confirm their setup. Nothing is stored. */
  async sendTest(): Promise<TestResult> {
    const config = this.options.channels();
    const today = localDate(this.now());
    const sample: PriceDropEvent = {
      itemId: 'test',
      productName: 'Test alert from MicroTrack (not a real price drop)',
      productUrl: 'https://www.microcenter.com/',
      storeId: '029',
      purchasePriceCents: 34999,
      newPriceCents: 31999,
      refundCents: 3000,
      daysLeft: 10,
      expiresAt: today,
    };
    const attempt = async (channel: AlertChannel, configured: boolean): Promise<string> => {
      if (!configured) return 'Not set up.';
      try {
        await this.send(channel, config, [sample], `test-${this.now().getTime()}`);
        // The channel demonstrably works: retry anything that was waiting on it.
        this.health[channel] = { failures: 0, retryAt: 0, error: null };
        return 'Sent.';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const result = { discord: await attempt('discord', config.discordWebhook !== null), email: await attempt('email', config.email !== null) };
    void this.flush();
    return result;
  }
}

function parseDrop(payload: string): PriceDropEvent | null {
  try {
    const value = JSON.parse(payload) as Partial<PriceDropEvent> | null;
    if (!value || typeof value !== 'object') return null;
    const numbers = [value.purchasePriceCents, value.newPriceCents, value.refundCents, value.daysLeft];
    if (numbers.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return null;
    if (typeof value.itemId !== 'string' || typeof value.productUrl !== 'string' || typeof value.storeId !== 'string') return null;
    if (typeof value.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.expiresAt)) return null;
    if (value.productName !== null && typeof value.productName !== 'string') return null;
    return value as PriceDropEvent;
  } catch {
    return null;
  }
}
