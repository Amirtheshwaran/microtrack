import { DatabaseSync } from 'node:sqlite';
import type { ScrapeStatus } from '../scraper/types';
import type { ItemStatus, PriceLogEntry, TrackedItem } from './types';

/**
 * SQLite storage, using the SQLite that ships inside Node / Electron so there
 * is no native module to compile. Money is stored as integer cents and dates
 * as YYYY-MM-DD text.
 */

const MIGRATIONS: string[] = [
  `
  CREATE TABLE tracked_items (
    id                   TEXT PRIMARY KEY,
    product_url          TEXT NOT NULL,
    product_id           TEXT NOT NULL,
    product_name         TEXT,
    sku                  TEXT,
    store_id             TEXT NOT NULL,
    purchase_price_cents INTEGER NOT NULL CHECK (purchase_price_cents > 0),
    current_price_cents  INTEGER,
    lowest_price_cents   INTEGER,
    in_stock             INTEGER,
    purchase_date        TEXT NOT NULL,
    expires_at           TEXT NOT NULL,
    status               TEXT NOT NULL CHECK (status IN ('ACTIVE', 'PRICE_DROPPED', 'EXPIRED')),
    last_checked_at      TEXT,
    last_attempt_at      TEXT,
    last_check_status    TEXT,
    last_check_message   TEXT,
    alerted_price_cents  INTEGER,
    created_at           TEXT NOT NULL
  );
  CREATE INDEX idx_items_status ON tracked_items (status, expires_at);

  CREATE TABLE price_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id     TEXT NOT NULL REFERENCES tracked_items (id) ON DELETE CASCADE,
    price_cents INTEGER NOT NULL,
    in_stock    INTEGER,
    checked_at  TEXT NOT NULL
  );
  CREATE INDEX idx_logs_item ON price_logs (item_id, checked_at);

  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 2: outbox of price-drop alerts. Deliberately no foreign key to
  // tracked_items: an alert already found should still go out if the item is
  // removed, and the payload carries everything needed to send it.
  `
  CREATE TABLE alerts (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id          TEXT NOT NULL,
    payload          TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    discord          TEXT NOT NULL CHECK (discord IN ('pending', 'sent', 'skipped', 'failed')),
    email            TEXT NOT NULL CHECK (email IN ('pending', 'sent', 'skipped', 'failed')),
    discord_attempts INTEGER NOT NULL DEFAULT 0,
    email_attempts   INTEGER NOT NULL DEFAULT 0,
    last_error       TEXT
  );
  `,
];

export type AlertChannel = 'discord' | 'email';
export type AlertState = 'pending' | 'sent' | 'skipped' | 'failed';

export interface StoredAlert {
  id: number;
  itemId: string;
  payload: string;
  createdAt: string;
  discord: AlertState;
  email: AlertState;
}

// Column names are chosen from this fixed map, never from input.
const ALERT_COLUMNS: Record<AlertChannel, { state: string; attempts: string }> = {
  discord: { state: 'discord', attempts: 'discord_attempts' },
  email: { state: 'email', attempts: 'email_attempts' },
};

type Row = Record<string, unknown>;

const COLUMNS: Record<keyof TrackedItem, string> = {
  id: 'id',
  productUrl: 'product_url',
  productId: 'product_id',
  productName: 'product_name',
  sku: 'sku',
  storeId: 'store_id',
  purchasePriceCents: 'purchase_price_cents',
  currentPriceCents: 'current_price_cents',
  lowestPriceCents: 'lowest_price_cents',
  inStock: 'in_stock',
  purchaseDate: 'purchase_date',
  expiresAt: 'expires_at',
  status: 'status',
  lastCheckedAt: 'last_checked_at',
  lastAttemptAt: 'last_attempt_at',
  lastCheckStatus: 'last_check_status',
  lastCheckMessage: 'last_check_message',
  alertedPriceCents: 'alerted_price_cents',
  createdAt: 'created_at',
};

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const int = (value: unknown): number | null => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null);
const bool = (value: unknown): boolean | null => {
  const n = int(value);
  return n === null ? null : n !== 0;
};

function toItem(row: Row): TrackedItem {
  return {
    id: String(row['id']),
    productUrl: String(row['product_url']),
    productId: String(row['product_id']),
    productName: text(row['product_name']),
    sku: text(row['sku']),
    storeId: String(row['store_id']),
    purchasePriceCents: int(row['purchase_price_cents']) ?? 0,
    currentPriceCents: int(row['current_price_cents']),
    lowestPriceCents: int(row['lowest_price_cents']),
    inStock: bool(row['in_stock']),
    purchaseDate: String(row['purchase_date']),
    expiresAt: String(row['expires_at']),
    status: String(row['status']) as ItemStatus,
    lastCheckedAt: text(row['last_checked_at']),
    lastAttemptAt: text(row['last_attempt_at']),
    lastCheckStatus: text(row['last_check_status']) as ScrapeStatus | null,
    lastCheckMessage: text(row['last_check_message']),
    alertedPriceCents: int(row['alerted_price_cents']),
    createdAt: String(row['created_at']),
  };
}

function toSql(value: unknown): string | number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'string') return value;
  throw new Error(`Unsupported value for the database: ${typeof value}`);
}

export class TrackerDb {
  private readonly db: DatabaseSync;

  /** @param file Path to the database file, or ":memory:" for tests. */
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
      if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
      this.migrate();
    } catch (error) {
      // Do not leave a half-opened file handle behind (a corrupt file only fails here, on first use).
      try {
        this.db.close();
      } catch {
        // Nothing more to release.
      }
      throw error;
    }
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as Row | undefined;
    const current = int(row?.['user_version']) ?? 0;
    if (current > MIGRATIONS.length) {
      throw new Error('This database was created by a newer version of MicroTrack.');
    }
    for (let version = current; version < MIGRATIONS.length; version++) {
      const sql = MIGRATIONS[version];
      if (sql === undefined) continue;
      this.transaction(() => {
        this.db.exec(sql);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }

  /** Runs `work` atomically: everything it writes is kept, or nothing is. */
  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction is already gone; the original error is the one that matters.
      }
      throw error;
    }
  }

  insertItem(item: TrackedItem): void {
    const keys = Object.keys(COLUMNS) as Array<keyof TrackedItem>;
    const sql = `INSERT INTO tracked_items (${keys.map((k) => COLUMNS[k]).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
    this.db.prepare(sql).run(...keys.map((k) => toSql(item[k])));
  }

  updateItem(id: string, changes: Partial<TrackedItem>): void {
    const keys = (Object.keys(changes) as Array<keyof TrackedItem>).filter((k) => k !== 'id' && k in COLUMNS && changes[k] !== undefined);
    if (keys.length === 0) return;
    const sql = `UPDATE tracked_items SET ${keys.map((k) => `${COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`;
    this.db.prepare(sql).run(...keys.map((k) => toSql(changes[k])), id);
  }

  getItem(id: string): TrackedItem | null {
    const row = this.db.prepare('SELECT * FROM tracked_items WHERE id = ?').get(id) as Row | undefined;
    return row ? toItem(row) : null;
  }

  listItems(): TrackedItem[] {
    const rows = this.db.prepare('SELECT * FROM tracked_items ORDER BY purchase_date DESC, created_at DESC, id').all() as Row[];
    return rows.map(toItem);
  }

  /** True when this product is already tracked for the same store and purchase day. */
  hasItem(productId: string, storeId: string, purchaseDate: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM tracked_items WHERE product_id = ? AND store_id = ? AND purchase_date = ? LIMIT 1')
      .get(productId, storeId, purchaseDate);
    return row !== undefined;
  }

  deleteItem(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM tracked_items WHERE id = ?').run(id).changes) > 0;
  }

  addPriceLog(entry: PriceLogEntry): void {
    this.db
      .prepare('INSERT INTO price_logs (item_id, price_cents, in_stock, checked_at) VALUES (?, ?, ?, ?)')
      .run(entry.itemId, entry.priceCents, toSql(entry.inStock), entry.checkedAt);
  }

  listPriceLogs(itemId: string): PriceLogEntry[] {
    const rows = this.db.prepare('SELECT * FROM price_logs WHERE item_id = ? ORDER BY checked_at, id').all(itemId) as Row[];
    return rows.map((row) => ({
      itemId: String(row['item_id']),
      priceCents: int(row['price_cents']) ?? 0,
      inStock: bool(row['in_stock']),
      checkedAt: String(row['checked_at']),
    }));
  }

  addAlert(alert: Omit<StoredAlert, 'id'>): void {
    this.db
      .prepare('INSERT INTO alerts (item_id, payload, created_at, discord, email) VALUES (?, ?, ?, ?, ?)')
      .run(alert.itemId, alert.payload, alert.createdAt, alert.discord, alert.email);
  }

  listPendingAlerts(channel: AlertChannel): StoredAlert[] {
    const column = ALERT_COLUMNS[channel].state;
    const rows = this.db.prepare(`SELECT * FROM alerts WHERE ${column} = 'pending' ORDER BY id`).all() as Row[];
    return rows.map((row) => ({
      id: int(row['id']) ?? 0,
      itemId: String(row['item_id']),
      payload: String(row['payload']),
      createdAt: String(row['created_at']),
      discord: String(row['discord']) as AlertState,
      email: String(row['email']) as AlertState,
    }));
  }

  setAlertState(id: number, channel: AlertChannel, state: AlertState, error: string | null): void {
    const column = ALERT_COLUMNS[channel].state;
    this.db.prepare(`UPDATE alerts SET ${column} = ?, last_error = ? WHERE id = ?`).run(state, error, id);
  }

  /** Adds one failed attempt and returns the new count. */
  bumpAlertAttempts(id: number, channel: AlertChannel): number {
    const column = ALERT_COLUMNS[channel].attempts;
    this.db.prepare(`UPDATE alerts SET ${column} = ${column} + 1 WHERE id = ?`).run(id);
    const row = this.db.prepare(`SELECT ${column} AS attempts FROM alerts WHERE id = ?`).get(id) as Row | undefined;
    return int(row?.['attempts']) ?? 0;
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    return text(row?.['value']);
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  close(): void {
    this.db.close();
  }
}
